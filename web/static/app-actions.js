// Bento web app — thread actions, undoable actions, keyboard shortcuts. Split from app.js by area (a2773). Plain classic script,
// loaded in order with defer; shares one global lexical scope with the other app-*.js
// parts. Shared state is in app-state.js (loaded first).
"use strict";

  // --- Thread actions (archive / delete / read / unread / star) -------------
  //
  // An action is applied to Bento at once (optimistic, mirrored locally for an instant
  // reaction), then POSTed; the server queues it for the extension to mirror in Gmail and
  // rolls Bento back if Gmail refuses. We learn of a rollback by polling /api/actions/failures.

  // The server's time at the last failure poll, so the next one only surfaces new ones. Seeded at init
  // (nothing to catch up on at load).
  let actionFailureCursor = "";
  const toldActionFailures = new Set(); // ids already toasted: two polls can overlap on a busy server

  function isInboxView() {
    return (
      selection.kind === "allinboxes" ||
      (selection.kind === "folder" && selection.folder === "inbox")
    );
  }

  function isArchivedView() {
    return selection.kind === "folder" && selection.folder === "archived";
  }

  // One list with an action applied, for the view on screen. Changed rows are copied, never edited in place:
  // the undo snapshot and the device cache keep the originals.
  function listAfterAction(verb, ids, list) {
    const set = new Set(ids);
    const without = function () { return list.filter(function (t) { return !set.has(t.thread_id); }); };
    const flagged = function (flag, on) {
      return list.map(function (t) {
        return set.has(t.thread_id) ? Object.assign({}, t, { [flag]: on }) : t;
      });
    };
    if (verb === "trash") {
      // Trash drops it from every view but Trash.
      return selection.kind === "folder" && selection.folder === "trash" ? list : without();
    }
    // Archive (and Messenger's Delete chat / Report spam) drops it from the inbox views; the outbound part
    // of delete/spam is the mirror.
    if (verb === "archive" || verb === "delete" || verb === "spam") return isInboxView() ? without() : list;
    // "Move to Inbox": the thread leaves the Archived view, symmetric to archive (a2795).
    if (verb === "unarchive") return isArchivedView() ? without() : list;
    if (verb === "read" || verb === "unread") return flagged("unread", verb === "unread");
    if (verb === "star" || verb === "unstar") return flagged("starred", verb === "star");
    return list;
  }

  // Mirror an applied action in the loaded threads so the list reacts before the server replies.
  // searchResults is a separate array; a search row must change at once too (a2821: a starred search row
  // stayed an outline, so a second click re-sent star instead of unstar).
  function applyActionLocally(verb, ids) {
    allThreads = listAfterAction(verb, ids, allThreads);
    searchResults = listAfterAction(verb, ids, searchResults);
  }

  // Actions the server's copy of a list may not show yet: held for undo, on their way, or recorded only after
  // that list was asked for. A list loaded meanwhile must not bring an archived row back (a2795).
  // { verb, threadIds, settledAt } -- settledAt is 0 until the server has it.
  let unsettledActions = [];
  const SETTLED_KEEP_MS = 60000; // longer than any list request takes
  const BEACON_SETTLE_MS = 5000; // a beacon reports nothing back, so allow it this long to land

  function actionTopic(verb) {
    if (verb === "read" || verb === "unread") return "unread";
    if (verb === "star" || verb === "unstar") return "starred";
    return "place";
  }

  // A newer action on the same thread replaces the older one: archive, then Move to Inbox, leaves it there.
  function trackUnsettled(action) {
    const ids = new Set(action.threadIds);
    const cutoff = Date.now() - SETTLED_KEEP_MS;
    unsettledActions = unsettledActions.filter(function (a) { return !a.settledAt || a.settledAt > cutoff; });
    unsettledActions.forEach(function (a) {
      if (actionTopic(a.verb) !== actionTopic(action.verb)) return;
      a.threadIds = a.threadIds.filter(function (id) { return !ids.has(id); });
    });
    unsettledActions.push(action);
  }

  function dropUnsettled(action) {
    unsettledActions = unsettledActions.filter(function (a) { return a !== action; });
  }

  // A list as the server (or the cache) had it at ``requestedAt``, with every action it can't know about applied.
  function withUnsettledActions(list, requestedAt) {
    return unsettledActions.reduce(function (out, a) {
      return a.settledAt && a.settledAt < requestedAt ? out : listAfterAction(a.verb, a.threadIds, out);
    }, list);
  }

  function actionToast(verb, threadIds) {
    const n = threadIds.length;
    const noun = n === 1 ? "conversation" : "conversations";
    const label = {
      archive: "Archived", unarchive: "Moved to Inbox", trash: "Moved to Trash", read: "Marked read",
      unread: "Marked unread", star: "Starred", unstar: "Unstarred", delete: "Deleted",
      spam: "Reported as spam", mute: "Muted", unmute: "Unmuted",
    }[verb] || "Done";
    return label + " " + n + " " + noun + bentoTrashNote(verb, threadIds, bentoMirrorOn("messages", appSettings));
  }

  // ---- Undoable, hold-then-commit actions (Gmail's undo toast) ----------------
  //
  // An action is applied to the list IMMEDIATELY (optimistic — the row leaves at once) but the server
  // call is HELD for UNDO_WINDOW_MS behind an "… · Undo" toast. Undo within the window cancels it, so
  // nothing ever reaches Bento or Gmail. Otherwise it commits. A held action is flushed (committed)
  // when a second action starts and when the app is hidden/closed (pagehide / visibilitychange), via
  // sendBeacon/keepalive, so closing the phone within the window never silently drops an archive.
  const UNDO_WINDOW_MS = 8000;
  let pendingAction = null; // { verb, threadIds, snapshot, timer, unsettled }

  function hideToast() {
    const h = document.getElementById("bento-toast");
    if (h) h.classList.remove("is-shown");
  }

  // The lists as they stood, to put back if the action is undone. ``seq`` says which load they came from.
  function captureActionSnapshot() {
    return { all: allThreads, search: searchResults, seq: loadSeq };
  }

  // Send the held action to the server. ``useBeacon`` (page hiding/closing) uses sendBeacon or a
  // keepalive fetch so the POST survives the page going away. Clears the pending slot either way.
  function commitPendingAction(useBeacon) {
    if (!pendingAction) return;
    const p = pendingAction;
    pendingAction = null;
    if (p.timer) clearTimeout(p.timer);
    // confirm_live arms an irreversible Messenger mirror (Delete chat / Report spam) to run live for this one
    // action despite the global dry-run; it rides only when the toolbar's confirm dialog was cleared (a2795).
    const payload = { action: p.verb, thread_ids: p.threadIds };
    if (p.confirmLive) payload.confirm_live = true;
    const body = JSON.stringify(payload);
    if (useBeacon) p.unsettled.settledAt = Date.now() + BEACON_SETTLE_MS;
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
        dropUnsettled(p.unsettled);
        showToast("Couldn't apply that action — restored.", "danger");
        loadThreads();
      } else {
        p.unsettled.settledAt = Date.now();
      }
    }).catch(function (err) {
      console.warn("Bento: applying action failed", err);
      dropUnsettled(p.unsettled);
      if (!useBeacon) { showToast("Couldn't apply that action.", "danger"); loadThreads(); }
    });
  }

  // Cancel the held action and put the list back exactly as it was. When another list was loaded since, the
  // snapshot is of something no longer on screen, so load that one again instead.
  function undoPendingAction() {
    if (!pendingAction) return;
    const p = pendingAction;
    pendingAction = null;
    if (p.timer) clearTimeout(p.timer);
    dropUnsettled(p.unsettled);
    if (p.snapshot.seq === loadSeq) {
      allThreads = p.snapshot.all;
      if (searchMode) searchResults = p.snapshot.search;
      applyCurrentView();
    } else if (searchMode) {
      runSearch();
    } else {
      loadThreads(pageIndex);
    }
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
    const snapshot = captureActionSnapshot();
    const unsettled = { verb: verb, threadIds: ids.slice(), settledAt: 0 };
    trackUnsettled(unsettled);
    applyActionLocally(verb, ids);
    selectedIds.clear();
    applyCurrentView();

    const timer = setTimeout(function () {
      commitPendingAction(false);
      hideToast();
    }, UNDO_WINDOW_MS);
    pendingAction = {
      verb: verb, threadIds: ids, snapshot: snapshot, timer: timer, unsettled: unsettled,
      onUndoExtra: opts.onUndoExtra || null,
      confirmLive: !!opts.confirmLive,
    };
    // "Archived N conversations · Undo" — the toast lingers through the undo window.
    showToast(opts.toastText || actionToast(verb, ids), "success",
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
    // thread detail is NOT a modal here — its own shortcuts (u/e/r/…) stay live. editorOpening covers the
    // async gap while a compose/reply is being created but its overlay is not yet shown, so a stray key can't
    // act on the thread underneath (a2795: Compose opening once archived+starred the thread behind it).
    if (!settingsView.hidden || !accountDetailView.hidden || !editorView.hidden
        || !labelPickerView.hidden || !draftsView.hidden || editorOpening) return;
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
        if (intent.kind === "reply" && currentThread && currentThread.source === "messages") {
          if (textArea) textArea.input.focus();
          break;
        }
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
      actionFailureCursor = (res && res.cursor) || "";
    } catch (err) { console.warn("Bento: seeding action failures failed", err); }
  }

  // Poll for actions the source refused (server already rolled Bento back); toast and refresh. Covers Gmail
  // AND the Messenger/Messages mirror (a mute/archive/… the extension couldn't actuate), so the wording is
  // source-neutral -- the failure must surface whatever the source (a2795 M19).
  async function pollActionFailures() {
    try {
      const res = await getJSON("/api/actions/failures?since=" + encodeURIComponent(actionFailureCursor));
      if (res && res.cursor) actionFailureCursor = res.cursor;
      const failures = ((res && res.failures) || []).filter(function (f) { return !toldActionFailures.has(f.id); });
      failures.forEach(function (f) { toldActionFailures.add(f.id); });
      if (failures.length) {
        const n = failures.length;
        showToast(
          n === 1 && failures[0].action === "delete"
            ? "Couldn't delete that chat in Messenger. It's back in your inbox."
            : "Couldn't apply " + n + " " + (n === 1 ? "action" : "actions") + " — restored.",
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
  let sendPollRunning = false; // two at once would both see the same failure and announce it twice
  async function pollSendFailures() {
    if (sendPollRunning) return;
    sendPollRunning = true;
    try {
      const res = await getJSON("/api/sends/failures?since=" + encodeURIComponent(sendFailureCursor));
      if (res && res.cursor) sendFailureCursor = res.cursor;
      const failures = (res && res.failures) || [];
      failures.forEach(function (d) {
        // Flip the still-showing optimistic bubble to its failed state (a2795 M19), then toast. A maybe_sent
        // one reads "Check first: …", never "Couldn't send", and its button says Open, not Retry (a2828).
        markPendingSendFailed(d.id, d.result, d.maybe_sent);
        if (d.source === "messages") { // Retry and Edit sit under the text itself, not in the mail editor
          showToast(bentoSendTrouble(d.maybe_sent, d.result), "danger");
          return;
        }
        showToast(d.maybe_sent ? bentoSendTrouble(true, d.result) : "Couldn't send: " + (d.result || "unknown error"), "danger", {
          label: d.maybe_sent ? "Open" : "Retry",
          onClick: function () { openDraftById(d.id); },
        });
      });
    } catch (err) { console.warn("Bento: send-failure poll failed", err); } finally { sendPollRunning = false; }
  }

  // A send that fails is known to have failed within about 30 seconds of the extension taking it up, and the
  // usual 20-second poll could sit on that news for as long again: so look every 3 seconds for a while after
  // each send. Two minutes leaves room for a send that waits its turn first.
  const SEND_WATCH_MS = 120000;
  function watchSend() {
    const until = Date.now() + SEND_WATCH_MS;
    const timer = setInterval(function () {
      if (Date.now() > until) clearInterval(timer);
      else pollSendFailures();
    }, 3000);
  }

