// Bento web app — shell: list/thread routing, overlay + sync status, event hookup and
// initial load (the boot tail). Split from app.js (a2773); loaded LAST so every area
// function it wires and routes to is already defined.
"use strict";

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
  // Live new-conversation rows waiting behind the "N new" pill: when a delta brings a thread for the
  // view in front but the reader is scrolled down or has a thread open, the rows wait here (and the
  // pill shows their count) until the reader taps it. heldNewView is the listKey they were held for,
  // so a view change drops them (the new view's own load carries them). newPillEl is the pill button.
  let heldNewRows = [];
  let heldNewView = "";
  let newPillEl = null;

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
      if (k === "v") {
        // Decode the compact hash token back into a selection (string -> selection), or null.
        if (!val) view = null;
        else {
          const vparts = val.split(":");
          if (vparts[0] === "inbox") view = { kind: "allinboxes" };
          else if (vparts[0] === "folder") {
            view = { kind: "folder", account: decodeURIComponent(vparts[1] || ""), folder: decodeURIComponent(vparts[2] || "") };
          } else if (vparts[0] === "label") {
            const id = vparts[2] === "" ? null : Number(vparts[2]);
            view = { kind: "label", account: decodeURIComponent(vparts[1] || ""), id: id, path: decodeURIComponent(vparts[3] || "") };
          } else view = null;
        }
      }
      else if (k === "p") { const n = parseInt(val, 10); if (!isNaN(n)) page = n; }
    }
    return { threadId: threadId, view: view, page: page };
  }
  // Encode the current selection into the compact hash token (selection -> string). Colons separate
  // fields; emails/ids/paths carry no colon.
  function viewTail() {
    const sel = selection;
    let v;
    if (sel.kind === "folder") {
      v = "folder:" + encodeURIComponent(sel.account || "") + ":" + encodeURIComponent(sel.folder || "");
    } else if (sel.kind === "label") {
      v = "label:" + encodeURIComponent(sel.account || "") + ":" + (sel.id == null ? "" : sel.id) +
        ":" + encodeURIComponent(sel.path || "");
    } else {
      v = "inbox";
    }
    return "v=" + v + "&p=" + pageIndex;
  }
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
  // Resolves once that thread is drawn.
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
      if (!currentThread || currentThread.thread_id !== st.threadId) return renderThread(st.threadId);
    } else {
      closeThreadPane();
    }
    return Promise.resolve();
  }

  // Mail Bento holds only a preview of: its text is fetched as the conversation is opened, and drawn when it lands
  // (a2978). By thread id, the fetches under way.
  const BODY_POLL_MS = 500;
  const BODY_WAIT_MS = 20000;
  const BODY_REPLY_WAIT_MS = 8000;
  const bodyFetches = {};
  let openPaint = null; // {threadId, show}: draws a fresh copy of the conversation on screen

  function pause(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

  function fetchMissingBodies(threadDetail) {
    const threadId = threadDetail.thread_id;
    if (!threadDetail.preview_only || bodyFetches[threadId]) return;
    const until = Date.now() + BODY_WAIT_MS;
    async function follow() {
      let waiting = (await postJSON("/api/bodies/want", { thread_id: threadId })).waiting;
      while (waiting && renderedThreadId === threadId && Date.now() < until) {
        await pause(BODY_POLL_MS);
        const left = (await getJSON("/api/bodies/want?thread_id=" + encodeURIComponent(threadId))).waiting;
        if (left === waiting) continue;
        waiting = left;
        const fresh = await getJSON("/api/threads/" + encodeURIComponent(threadId));
        if (bentoCache) bentoCache.putDetail(threadId, fresh);
        if (openPaint && openPaint.threadId === threadId) openPaint.show(fresh);
      }
    }
    bodyFetches[threadId] = follow()
      .catch(function (err) { console.warn("Bento: fetching the rest of a message failed", err); })
      .then(function () { delete bodyFetches[threadId]; });
  }

  // Before a reply or forward is made: who a message went to comes with its text, so wait for one on its way.
  function bodiesHere(threadId) {
    if (!bodyFetches[threadId]) return Promise.resolve();
    showToast("Getting the rest of this message first.");
    return Promise.race([bodyFetches[threadId], pause(BODY_REPLY_WAIT_MS)]);
  }

  async function renderThread(threadId) {
    if (!threadId) return;
    const seq = ++threadLoadSeq;
    markThreadReadOnOpen(threadId);

    // Apply a thread-detail object to the detail UI. Called for the instant cached
    // paint and again for the fresh server copy; the overlay is opened only once, so
    // a second (network) paint updates content without re-pushing it on the stack.
    function show(threadDetail) {
      if (seq !== threadLoadSeq) return;
      // Guard against a stale/contaminated detail painting another thread's messages under this thread's header
      // (a2795 phone 3-way bug): render only the messages whose own ids belong to this thread_id, so the title,
      // the subtitle (newest message) and the cards can never come from three different threads again.
      const own = bentoDetailOwnMessages(threadDetail);
      currentThread = own.length === (threadDetail.messages || []).length
        ? threadDetail
        : Object.assign({}, threadDetail, { messages: own });

      const title = threadDetail.title || threadDetail.subject || "(no subject)";
      detailTitle.textContent = bentoIsChatSource(threadDetail.source) ? slackUnescape(title) : title;

      // Subtitle: who last spoke and when, drawn from the NEWEST message (messages are oldest-first, so
      // the last one) to match the list row -- the header had used messages[0], the oldest, and so showed
      // a months-old date on an active thread (a2795 UI).
      const msgs = currentThread.messages || [];
      const latest = msgs[msgs.length - 1] || {};
      const who = (latest.from_name || latest.from_address || "").trim();
      const when = formatDetailDate(latest.timestamp, latest.date);
      const parts = [];
      if (who) parts.push(who);
      if (when) parts.push(when);
      detailSubtitle.textContent = parts.join("  ·  ");

      paintToolbar();
      renderDetailLabelsBar();
      // Open on the account's preferred tab (Gmail→Summary, Slack→Original by default). setViewMode
      // kicks off summary generation itself when Summary is the shown tab, so no extra call here.
      // When the account has no AI (personal + no OpenRouter key), Summary can't work: disable that
      // toggle and open on Original so we never show an empty tab or fire a doomed model call.
      const aiOn = accountAiEnabled(threadDetail.account);
      toggleSummary.disabled = !aiOn;
      toggleSummary.title = aiOn ? "" : "Add an OpenRouter key to enable summaries.";
      currentThread._summaryRequested = false;
      // Keep the reader's chosen tab across a LIVE re-render of the already-open thread -- onCacheDelta
      // repaints via renderThread, which runs show() again, and resetting to the account default there
      // snapped Original back to Summary mid-read (a2795 flow 1b). renderedThreadId still names the
      // previously-rendered thread here (setViewMode updates it), so it equals this thread_id only on a
      // repaint of the same open thread; a genuinely fresh open (or a reopen after close, which clears it)
      // takes the account's default tab.
      const sameOpen = !!renderedThreadId && renderedThreadId === threadDetail.thread_id;
      setViewMode(bentoViewTabForPaint(sameOpen, aiOn, viewMode, accountDefaultTab(threadDetail.account)));
      if (detailView.hidden) {
        openOverlay(detailView, detailPanel);
        if (pageEl) pageEl.classList.add("is-detail-open");
      }
      // A fresh copy of the open conversation just painted; re-sync an open label picker's ticks to its
      // labels (a2923). A no-op when the picker is hidden, which it is on a normal open.
      refreshPickerTicks();
    }

    openPaint = { threadId: threadId, show: show };

    // The action toolbar (back + actions + N of M) is the top row, above the subject.
    function paintToolbar() {
      detailActionRow.textContent = "";
      detailActionRow.appendChild(messageToolbar());
    }
    // Everything the full paint shows. Unread shows only in the toolbar, and opening most threads changes it.
    function paintSignature(threadDetail) {
      return JSON.stringify(Object.assign({}, threadDetail, { unread: undefined }));
    }

    // Instant paint from the local cache when we have this thread (the <100 ms open).
    let paintedSig = null;
    if (bentoCache) {
      // Instant detail paint from cache. getDetail swallows and logs its own
      // failures (returning null), so a cache fault just falls through to fetch.
      const cached = await bentoCache.getDetail(threadId);
      // Don't paint a cached detail that is wholly another thread's messages (fully stale/contaminated): it has
      // nothing of this thread to show, so wait for the network copy rather than flash a foreign thread (a2795).
      const usable = cached && !((cached.messages || []).length && bentoDetailOwnMessages(cached).length === 0);
      if (seq === threadLoadSeq && usable) { paintedSig = paintSignature(cached); show(cached); }
    }
    try {
      const threadDetail = await getJSON("/api/threads/" + encodeURIComponent(threadId));
      // A slower earlier open must not clobber a thread the user has since switched to.
      if (seq !== threadLoadSeq) return;
      if (bentoCache) bentoCache.putDetail(threadId, threadDetail);
      // Repaint only when we hadn't painted from cache or the server copy actually
      // differs — avoids a redundant re-render and a second summary request.
      if (paintedSig === null || paintSignature(threadDetail) !== paintedSig) show(threadDetail);
      else if (currentThread) { currentThread.unread = threadDetail.unread; paintToolbar(); }
      fetchMissingBodies(threadDetail);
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
      // In server-search mode loadThreads() would exit the search and snap back to the inbox's Primary
      // tab; re-render the search results in place instead so the just-labelled row stays visible.
      if (searchMode) applyCurrentView();
      else loadThreads();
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
    // Close the top-most overlay -- but a modal dialog (settings, account detail, editor, drafts, label
    // picker) owns Escape until it is dismissed, so never skip past one to exit the thread and strand the
    // dialog open behind the inbox (a2795 UI). Prefer the top-most NON-detail overlay when one is open.
    let target = overlayStack[overlayStack.length - 1].overlay;
    if (target === detailView) {
      for (let i = overlayStack.length - 1; i >= 0; i--) {
        if (overlayStack[i].overlay !== detailView) { target = overlayStack[i].overlay; break; }
      }
    }
    // Closing the detail must go through the router (so the #thread/<id> hash clears and
    // browser-back stays consistent); other overlays (picker/settings) close directly.
    if (target === detailView) { exitThread(); return; }
    if (target === editorView) { closeEditor(); return; } // saves the last words typed
    closeOverlay(target);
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
    if (searchMode) await refreshSearch(); // loadThreads would throw the search away
    else await loadThreads();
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
  // On a NEW message, changing From re-derives the mode (Messenger compose gets a contact picker, M03);
  // onEditorFromChange schedules the save itself, so it replaces the plain save for the From control.
  editorFrom.addEventListener("change", onEditorFromChange);
  document.getElementById("editor-people-find").addEventListener("click", findPeople);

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
    // The ?v=<build id> on every script/stylesheet already guarantees a post-deploy load fetches a consistent
    // all-new set (a new index.html requests new-versioned URLs that match no old cache entry), so NO
    // controllerchange auto-reload is needed -- one would only double-reload after a deploy and, by navigating
    // mid-update, race the page it is on (a2795).
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("/sw.js").catch(function (err) {
        console.warn("Bento: service worker registration failed:", err);
      });
    });
  }

  // --- Initial load --------------------------------------------------------

  // The list's scroll container (null before the first render).
  function listSection() { return document.querySelector(".bento-list-section"); }

  // Whether the reader could take a new row sliding in at the top without losing their place: the
  // list is at the top AND no thread is open. Otherwise new rows wait behind the "N new" pill.
  function newRowsCanSlideIn() {
    const sec = listSection();
    const atTop = !sec || sec.scrollTop <= 1;
    return atTop && detailView.hidden && !currentThread;
  }

  // The "N new" pill, created on first use and parked at the top of the scroll container (a sibling of
  // inboxRoot, so re-rendering the list leaves it in place). Hidden when nothing is held.
  function renderNewPill() {
    if (!newPillEl) {
      const sec = listSection();
      if (!sec) return;
      newPillEl = el("button", "bento-new-pill");
      newPillEl.type = "button";
      newPillEl.addEventListener("click", flushNewPill);
      sec.insertBefore(newPillEl, sec.firstChild);
    }
    newPillEl.hidden = heldNewRows.length === 0;
    if (heldNewRows.length) newPillEl.textContent = heldNewRows.length + " new";
  }

  // Tap the pill: fold the held rows into the list in order, clear the pill, repaint, scroll to top.
  function flushNewPill() {
    if (!heldNewRows.length) return;
    const res = bentoCache.patchThreadList(allThreads, { threads: heldNewRows }, selection);
    if (res.changed) allThreads = withUnsettledActions(res.list, Date.now() - 3000);
    heldNewRows = [];
    renderNewPill();
    applyCurrentView();
    const sec = listSection();
    if (sec) sec.scrollTop = 0;
  }

  // A delta landed from GET /api/sync: patch what's on screen without a network
  // round-trip (the cache stores were already updated by cache.js). ``requestedAt`` is when it was asked for.
  function onCacheDelta(delta, requestedAt) {
    if (!delta || !bentoCache) return;
    delta = settleUndone(delta);
    const viewKey = bentoCache.listKey(selection);
    if (heldNewRows.length && viewKey !== heldNewView) { heldNewRows = []; renderNewPill(); }
    // The rows parked behind the pill aren't in allThreads, so patchThreadList can't reach them: reconcile
    // them against this delta directly (drop tombstoned/moved-out, swap in fresh upserts, dedupe) before
    // patching the visible list, so a tapped pill never re-inserts a dead thread or a stale copy. During a
    // search too: the next feed won't say again what this one did.
    if (heldNewRows.length) {
      heldNewRows = bentoCache.reconcileHeld(heldNewRows, delta, selection);
      renderNewPill();
    }
    // The list in front of the reader: drop archived/deleted rows, refresh changed ones in place, and
    // place new conversations for this view -- at the top when the reader is there, else behind the pill.
    // A list asked for after this delta already has all of it, and laying the older rows over it would bring
    // back a conversation that has left since (a3006).
    const res = requestedAt < listAskedAt ? { changed: false }
      : bentoCache.patchThreadList(allThreads, delta, selection);
    if (res.changed && searchMode) {
      listReloading = true; // not on screen now: clearSearch reads it again (a3031)
    } else if (res.changed) {
      // The delta was asked for a moment ago; an action settled since isn't in it.
      if (!res.inserted.length || newRowsCanSlideIn()) {
        allThreads = withUnsettledActions(res.list, Date.now() - 3000);
        applyCurrentView();
      } else {
        // Hold the new rows behind the pill, but apply the delta's updates/tombstones at once so the
        // rest of the view stays current. res.list has the new rows inserted, so take them back out.
        const held = new Set(res.inserted.map(function (r) { return String(r.thread_id); }));
        allThreads = withUnsettledActions(res.list.filter(function (r) {
          return !held.has(String(r.thread_id));
        }), Date.now() - 3000);
        // Dedupe: a thread already parked (and just reconciled above to its fresh copy) isn't held again.
        const alreadyHeld = new Set(heldNewRows.map(function (r) { return String(r.thread_id); }));
        res.inserted.forEach(function (r) {
          if (!alreadyHeld.has(String(r.thread_id))) heldNewRows.push(r);
        });
        heldNewView = viewKey;
        renderNewPill();
        applyCurrentView();
      }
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
    // Reload / deep-link: restore the list selection + page the hash names BEFORE loading, so the
    // first load fetches the right view at the right page (not always All inboxes, page 1).
    const route = hashState();
    if (route.view) selection = route.view;
    // Paint the last-known inbox from the device's local cache BEFORE any network round-trip, so a
    // returning or hard-refreshed phone shows its mail at once instead of a blank screen while the
    // network answers. A cold cache paints nothing here; loadThreads then shows "Loading…" and the
    // fresh fetch fills the list.
    await paintCachedThreads(route.view ? route.page : 0);
    // The fast loads the inbox and its controls need come first: settings (so the brief gate can
    // decide before loadThreads calls /api/brief) and labels (the label picker renders its rows from
    // them), then the authoritative inbox. /api/folders -- the sidebar, which can take most of a
    // second -- and the failure-toast seeds are deferred below so they never gate the inbox or the
    // label picker. loadThreads repaints from cache and then refreshes; delta sync patches live.

    // Declarations load in parallel with settings and never gate first render (a serial /api/sources
    // fetch delayed startup -- a2849 #140). Seed from the per-device UI-state cache (instant, correct on
    // reload), then refresh fire-and-forget beside settings and repaint when it lands.
    BENTO_SOURCES = uiState.sources || {};
    const settingsLoad = getJSON("/api/settings");
    getJSON("/api/sources").then(function (doc) {
      const byId = {};
      ((doc && doc.sources) || []).forEach(function (s) { if (s && s.id) byId[s.id] = s; });
      BENTO_SOURCES = byId;
      uiState.sources = byId;
      persistUiState();
      sourcesReadGate.settle(); // declarations are in: a waiting platform search can read them now
      applyCurrentView();  // capability-gated controls fill in now the declarations are in
    }).catch(function (e) {
      console.warn("Bento: loading source declarations failed", e);
      sourcesReadGate.settle(); // the read failed; the cached seed stands as the fallback, search must not wait on
    });
    try { appSettings = (await settingsLoad) || {}; } catch (e) { console.warn("Bento: loading settings failed", e); appSettings = {}; }
    await loadLabels();
    // He can search from the cached list before this line is reached, and loadThreads would throw that search
    // away (a3000). The search stays, and the list is read when he leaves it.
    if (searchMode) listReloading = true;
    else await loadThreads(route.view ? route.page : 0);
    // The thread the hash names, after the list so the stepper's "N of M" and prev/next have allThreads to work
    // with, and after the account preferences that pick its reading tab. The sidebar comes last: its counts can
    // take many seconds on a busy server, and a reloaded conversation must not wait for them (a2795).
    await loadAccountPrefs();
    await applyRoute();
    // Seed the failure toasts (not inbox-critical, so after the inbox is live).
    await seedActionFailures();
    await seedSendFailures();
    // Start delta sync: poll GET /api/sync?since=<cursor> and patch changes in place.
    if (bentoCache) bentoCache.startDeltaSync(onCacheDelta);
    // Watch for actions Gmail refused (rollback) and sends that failed, as toasts.
    setInterval(pollActionFailures, 20000);
    setInterval(pollSendFailures, 20000);
    await loadFolders();
    if (route.view) renderSidebar();
  })();

  // Browser back/forward (and the back arrow's history.back()) drive the detail open/close.
  window.addEventListener("popstate", function () { applyRoute(); });

  // Drive the header freshness from /api/status -- the SAME connected signal Settings uses (a current
  // version check-in within the server's connected window) -- and keep it current on an interval, so
  // the header and Settings never disagree. "Browser didn't respond" is NOT set here: it belongs only
  // to the post-refresh path (an actual /api/sync POST the browser didn't answer); the periodic poll
  // only distinguishes connected ("Last synced …") from not connected ("No browser connected …").
  async function refreshSyncStatus() {
    // " · N source(s) quiet" when any source has gone quiet, so a gone-quiet source shows from the
    // inbox without opening Settings. Non-fatal: a failed source-health fetch recovers to no marker.
    const report = await getJSON("/api/sources/health").catch(function (err) {
      console.warn("Bento: source-health poll failed", err);
      return null;
    });
    const quiet = ((report && report.health) || []).filter(function (row) { return row && row.quiet; }).length;
    const quietMarker = quiet ? " · " + quiet + " source" + (quiet === 1 ? "" : "s") + " quiet" : "";
    try {
      const status = await getJSON("/api/status");
      setSyncStatus(
        (status.connected ? "Last synced " : "No browser connected — last synced ") +
          lastSyncedLabel(status.last_sync) + quietMarker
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
