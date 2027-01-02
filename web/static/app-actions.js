// Bento web app — thread actions, undoable actions, keyboard shortcuts. Split from app.js by area (a2773). Plain classic script,
// loaded in order with defer; shares one global lexical scope with the other app-*.js
// parts. Shared state is in app-state.js (loaded first).
"use strict";

  // --- Thread actions (archive / delete / read / unread / star) -------------
  //
  // An action is applied to Bento at once (optimistic, mirrored locally for an instant
  // reaction) and POSTed; the server queues it for the extension to mirror in Gmail and
  // rolls Bento back if Gmail refuses. We learn of a rollback by polling /api/actions/failures.

  // The server's time at the last failure poll, so the next one only surfaces new ones. Seeded at init
  // (nothing to catch up on at load).
  let actionFailureCursor = "";
  let heldActions = []; // what the sites haven't taken yet, as last polled; the open conversation shows its own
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

  function isTrashView() {
    return selection.kind === "folder" && selection.folder === "trash";
  }

  // One list with an action applied, for the view on screen. Changed rows are copied, never edited in place:
  // the undo snapshot and the device cache keep the originals. ``labelList`` is what a "labels" change left on them.
  function listAfterAction(verb, ids, list, labelList) {
    const set = new Set(ids);
    const without = function () { return list.filter(function (t) { return !set.has(t.thread_id); }); };
    const flagged = function (flag, on) {
      return list.map(function (t) {
        return set.has(t.thread_id) ? Object.assign({}, t, { [flag]: on }) : t;
      });
    };
    if (verb === "trash") {
      // Trash drops it from every view but Trash.
      return isTrashView() ? list : without();
    }
    // Archiving a chat takes it out of Trash. Mail stays in Gmail's (a2909).
    if (verb === "archive" && isTrashView()) {
      return list.filter(function (t) { return !set.has(t.thread_id) || !bentoIsChatSource(t.source); });
    }
    // Archive (and Messenger's Delete chat / Report spam) drops it from the inbox views; the outbound part
    // of delete/spam is the mirror.
    if (verb === "archive" || verb === "delete" || verb === "spam") return isInboxView() ? without() : list;
    // "Move to Inbox": the thread leaves the Archived view, symmetric to archive (a2795), and Trash (a2909).
    if (verb === "unarchive") return isArchivedView() || isTrashView() ? without() : list;
    if (verb === "read" || verb === "unread") return flagged("unread", verb === "unread");
    if (verb === "star" || verb === "unstar") return flagged("starred", verb === "star");
    if (verb === "labels") return flagged("labels", labelList);
    return list;
  }

  // Mirror an applied action in the loaded threads so the list reacts before the server replies.
  // searchResults is a separate array; a search row must change at once too (a2821: a starred search row
  // stayed an outline, so a second click re-sent star instead of unstar).
  function applyActionLocally(verb, ids, labelList) {
    allThreads = listAfterAction(verb, ids, allThreads, labelList);
    // Assign searchResults directly rather than through showSearchResults: a removed row's id must stay in
    // searchShownIds so a not-yet-mirrored page can't re-serve it before the server catches up, and a changed
    // (copied) row keeps its id either way. putListsBack rebuilds the set on undo.
    searchResults = listAfterAction(verb, ids, searchResults, labelList);
  }

  // Actions the server's copy of a list may not show yet: still on their way to it, or recorded only after
  // that list was asked for. A list loaded meanwhile must not bring an archived row back (a2795).
  // { verb, threadIds, settledAt } -- settledAt is 0 until the server has it. A "labels" one carries its labels too.
  let unsettledActions = [];
  const SETTLED_KEEP_MS = 60000; // longer than any list request takes

  function actionTopic(verb) {
    if (verb === "read" || verb === "unread") return "unread";
    if (verb === "star" || verb === "unstar") return "starred";
    if (verb === "labels") return "labels";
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
      return a.settledAt && a.settledAt < requestedAt ? out : listAfterAction(a.verb, a.threadIds, out, a.labels);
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

  // ---- Undoable actions (Gmail's undo toast) ----------------------------------
  //
  // An action leaves the list at once and is POSTed at once, so closing Bento can't lose it. The server holds it
  // back from Gmail (or the chat site) for its own undo window, and Undo asks the server to take it back.
  // The toast's Undo lasts as long as that window, but counts from the press, so it is gone first.
  const UNDO_WINDOW_MS = 8000;
  const RESEND_AFTER_MS = 1000; // one more try for a POST that never got an answer
  let undoable = null; // the action the toast's Undo is for: { threadIds, snapshot, timer, unsettled, saved, onUndoExtra }

  function hideToast() {
    const h = document.getElementById("bento-toast");
    if (h) h.classList.remove("is-shown");
  }

  // The lists as they stood, to put back if the action is undone. ``seq`` says which load they came from.
  function captureActionSnapshot() {
    return { all: allThreads, search: searchResults, seq: loadSeq };
  }

  // Put the lists back as they stood before an action, but for the other actions pressed since. False when another
  // list was loaded meanwhile: the snapshot is then of something no longer on screen.
  function putListsBack(snapshot) {
    if (snapshot.seq !== loadSeq) return false;
    allThreads = withUnsettledActions(snapshot.all, 0);
    if (searchMode) {
      // Keep the pages loaded since the snapshot. The snapshot predates them, and their ids linger in searchShownIds,
      // so replacing searchResults wholesale would both drop the extra page and leave Load more filtering it out for
      // good. New list = the snapshot plus the rows paged in since, by thread id; showSearchResults rebuilds the id set
      // in step. concat/filter build fresh arrays, so when the action returned the same array (snapshot.search then
      // grown in place by Load more, snapshot.search === searchResults), the dedup drops the lot and nothing doubles.
      const had = new Set(snapshot.search.map(function (t) { return t.thread_id; }));
      const sinceSnapshot = searchResults.filter(function (t) { return !had.has(t.thread_id); });
      showSearchResults(withUnsettledActions(snapshot.search.concat(sinceSnapshot), 0));
    }
    applyCurrentView();
    return true;
  }

  function reloadLists() {
    return searchMode ? runSearch(true) : loadThreads(pageIndex);
  }

  // Writes about the same conversation go out one after the other: sent together, a quick second press (or the Undo)
  // could reach the server first. ``send`` never rejects.
  let actionWrites = []; // { threadIds, done }
  function inTurn(threadIds, send) {
    const ids = new Set(threadIds);
    const before = actionWrites.filter(function (w) { return w.threadIds.some(function (id) { return ids.has(id); }); });
    const write = { threadIds: threadIds };
    const sent = before.length ? Promise.all(before.map(function (w) { return w.done; })).then(send) : send();
    write.done = sent.finally(function () {
      actionWrites = actionWrites.filter(function (w) { return w !== write; });
    });
    actionWrites.push(write);
    return write.done;
  }

  // POST JSON so that it survives the page going away. An error says why in words for the toast; ``unanswered`` is
  // set when the server may never have seen it.
  async function postKept(url, payload) {
    let resp;
    try {
      resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        keepalive: true,
      });
    } catch (err) {
      throw Object.assign(new Error("Bento's server can't be reached"), { unanswered: true, cause: err });
    }
    if (!resp.ok) {
      const said = await resp.json().catch(function (err) {
        console.warn("Bento: the server's error had no words", err);
        return {};
      });
      throw new Error(said.error || "Bento's server answered with error " + resp.status);
    }
    return resp.json();
  }

  // A name for one press, so the server applies it once however often it is sent.
  function pressKey() {
    return Array.from(crypto.getRandomValues(new Uint32Array(4)), function (n) { return n.toString(36); }).join("-");
  }

  // Record an action on the server. Resolves to the recorded actions, which Undo needs; when it could not be
  // recorded, it puts the conversations back, says why, and resolves to none.
  async function saveAction(p, payload) {
    try {
      const saved = await postKept("/api/actions", payload).catch(function (err) {
        if (!err.unanswered) throw err;
        return new Promise(function (resolve) { setTimeout(resolve, RESEND_AFTER_MS); })
          .then(function () { return postKept("/api/actions", payload); });
      });
      // A conversation the server could not act on (re-keyed by a sync, say) is missing from the count.
      const wanted = p.threadIds.length;
      const missed = wanted - (saved.applied || 0);
      if (missed > 0) {
        const which = missed < wanted ? " to " + missed + " of " + wanted + " conversations" : "";
        failAction(p, "Couldn't apply that action" + which + " — restored. Bento couldn't save it.", true);
      }
      p.unsettled.settledAt = Date.now();
      return saved.actions || [];
    } catch (err) {
      console.warn("Bento: applying action failed", err);
      failAction(p, "Couldn't apply that action" + (err.unanswered ? " — restored. " : ": ") + err.message + ".",
        !err.unanswered);
      return [];
    }
  }

  // Show the list as the server has it and say what went wrong. ``answered`` is false when the server can't be
  // reached: the rows then go back by themselves. An answer may still have saved some of them, so it is asked again.
  function failAction(p, said, answered) {
    dropUnsettled(p.unsettled);
    if (undoable === p) { clearTimeout(p.timer); undoable = null; }
    if (answered || !putListsBack(p.snapshot)) reloadLists();
    showToast(said, "danger");
  }

  // Take the action back: the list at once, then the server. When the server refuses, the list goes back to what
  // the server has and the toast says why.
  async function undoAction() {
    if (!undoable) return;
    const p = undoable;
    undoable = null;
    clearTimeout(p.timer);
    dropUnsettled(p.unsettled);
    noteUndone(p.threadIds);
    const shown = putListsBack(p.snapshot);
    hideToast();
    const undoing = inTurn(p.threadIds, function () { return p.saved.then(sendUndo); });
    // Composite action (Move to): also take off the label that was applied before the archive. Sent along with the
    // undo, not after its answer, or a reload in between would leave the label on (a2927).
    if (p.onUndoExtra) p.onUndoExtra(undoing.then(function (o) { return o.undone; }));
    const outcome = await undoing;
    p.threadIds.forEach(function (id) { justUndone.delete(id); });
    noteUndone(outcome.undone);
    if (!shown || outcome.trouble) reloadLists();
    if (outcome.trouble) showToast(outcome.trouble, "danger");
    // Undoing a star/unstar reverts the Starred counts too; refresh the sidebar to match (a2875).
    if (actionTopic(p.unsettled.verb) === "starred") loadFolders();
  }

  // Ask the server to take back what saveAction recorded. Resolves to the conversations it did that for and, when
  // it left any alone, what to tell Scott.
  async function sendUndo(actions) {
    if (!actions.length) return { undone: [], trouble: "" }; // never recorded, which saveAction has said
    try {
      const answer = await postKept("/api/actions/undo", { ids: actions.map(function (a) { return a.id; }) });
      const refused = answer.refused || [];
      const kept = new Set(refused.map(function (r) { return r.id; }));
      const undone = actions.filter(function (a) { return !kept.has(a.id); }).map(function (a) { return a.thread_id; });
      if (!refused.length) return { undone: undone, trouble: "" };
      const some = undone.length ? " for " + refused.length + " of " + actions.length + " conversations" : "";
      return { undone: undone, trouble: refused.some(function (r) { return r.reason === "changed"; })
        ? "Couldn't undo" + some + ": something newer has changed it since."
        : "Too late to undo" + some + ": it has already gone out." };
    } catch (err) {
      console.warn("Bento: undo failed", err);
      return { undone: [], trouble: "Couldn't undo: " + err.message + "." };
    }
  }

  // Conversations Undo is bringing back, or just did. A change feed that says one of them left was either asked for
  // before the Undo, and then the next feed lists it as back, or another device has archived it since, and then the
  // next feed doesn't. So the row waits for that one.
  const justUndone = new Map(); // thread id -> when
  const UNDONE_KEEP_MS = 5000;
  let inDoubt = new Set(); // the thread ids that wait
  function noteUndone(threadIds) {
    threadIds.forEach(function (id) { justUndone.set(id, Date.now()); });
  }
  // A change feed with those that wait taken out of the ones that left, and those found to have left put in.
  function settleUndone(delta) {
    const cutoff = Date.now() - UNDONE_KEEP_MS;
    justUndone.forEach(function (at, id) { if (at < cutoff) justUndone.delete(id); });
    const gone = (delta.tombstones && delta.tombstones.threads) || [];
    const back = new Set((delta.threads || []).map(function (t) { return t.thread_id; }));
    const doubted = new Set(gone.concat(Array.from(inDoubt)).filter(function (id) { return !back.has(id); }));
    inDoubt = new Set(Array.from(doubted).filter(function (id) { return justUndone.has(id); }));
    const left = Array.from(doubted).filter(function (id) { return !inDoubt.has(id); });
    return Object.assign({}, delta, { tombstones: { threads: left } });
  }

  // What Delete does to this conversation: its source's control, named for the confirm.
  function chatDelete(threadId) {
    const source = threadId.split(":")[0];
    const row = (allThreads || []).concat(searchResults || []).find(function (t) { return t && t.thread_id === threadId; });
    const name = ((row && (row.title || row.subject)) || "").trim();
    return bentoDeleteControl(source, bentoMirrorOn(source, appSettings), name);
  }

  // ``opts`` lets a composite action (Move to = label + archive) override the toast text and add an
  // extra undo step (reverting the label), which gets a promise of the conversations whose archive was undone.
  function doThreadAction(action, threadIds, value, opts) {
    if (!threadIds || !threadIds.length) return;
    opts = opts || {};
    // The star button passes the desired state; the server wants an explicit verb.
    const verb = action === "star" ? (value ? "star" : "unstar") : action;
    // A list row, swipe, key or the selection bar asks for Trash, which a LinkedIn chat (and a mirrored Messenger
    // chat) doesn't have: theirs is "Delete chat", which can't be undone, so it goes through the same confirm as
    // the open conversation's button, one chat at a time.
    if (verb === "trash" && !opts.confirmLive) {
      const chats = threadIds.filter(function (id) { return chatDelete(id).verb === "delete"; });
      if (chats.length) {
        const rest = threadIds.filter(function (id) { return chats.indexOf(id) < 0; });
        if (rest.length) doThreadAction("trash", rest, value, opts);
        if (chats.length > 1 || rest.length) {
          showToast("Delete chats one at a time: open the chat and use Delete chat.", "danger");
          return;
        }
        const del = chatDelete(chats[0]);
        bentoConfirmDialog({
          title: del.label, body: del.confirm, confirmLabel: del.label,
          onConfirm: function () { doThreadAction(del.verb, chats, undefined, { confirmLive: true }); },
        });
        return;
      }
    }
    if (undoable) clearTimeout(undoable.timer); // the toast is this action's now; the last one stands

    const ids = threadIds.slice();
    const p = {
      threadIds: ids,
      snapshot: captureActionSnapshot(),
      unsettled: { verb: verb, threadIds: ids.slice(), settledAt: 0 },
      onUndoExtra: opts.onUndoExtra || null,
    };
    trackUnsettled(p.unsettled);
    applyActionLocally(verb, ids);
    selectedIds.clear();
    applyCurrentView();

    p.timer = setTimeout(function () {
      if (undoable !== p) return;
      undoable = null;
      hideToast();
    }, UNDO_WINDOW_MS);
    undoable = p;
    // "Archived N conversations · Undo" — the toast lingers through the undo window.
    showToast(opts.toastText || actionToast(verb, ids), "success", { label: "Undo", onClick: undoAction });

    const payload = { action: verb, thread_ids: ids, hold: true, client_key: pressKey() };
    // confirm_live arms an irreversible Messenger mirror (Delete chat / Report spam) to run live for this one
    // action despite the global dry-run; it rides only when the toolbar's confirm dialog was cleared (a2795).
    if (opts.confirmLive) payload.confirm_live = true;
    p.saved = inTurn(ids, function () { return saveAction(p, payload); });
    // Refresh the sidebar counts once the write lands, without blocking the action (a2853; vibe parity:
    // main refreshed folder counts after star only). saveAction never rejects, so the action count the
    // sidebar shows now follows every archive/trash/read/star, not just stars -- which subsumes a2875's
    // star-only refresh (the Starred badge and folder counts, with no optimistic update, still track).
    // The catch keeps the chain from ever surfacing an unhandled rejection (a2875, gatehouse r5111912213).
    p.saved.then(function () { if (typeof loadFolders === "function") loadFolders(); })
      .catch(function (err) { console.warn("Bento: refreshing folder counts failed", err); });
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
  function moveCursor(delta) {
    const i = cursorIndex < 0 ? 0 : cursorIndex + delta;
    const rows = listRowEls();
    if (!rows.length) { cursorIndex = -1; return; }
    cursorIndex = Math.max(0, Math.min(i, rows.length - 1));
    rows.forEach(function (r, k) { r.classList.toggle("is-cursor", k === cursorIndex); });
    const row = rows[cursorIndex];
    if (row && row.scrollIntoView) row.scrollIntoView({ block: "nearest" });
  }

  // Whether the shortcut's target (the open thread, else the cursor row) is a chat conversation
  // (Slack or Messages). Slack has no Reply all / Forward (a/f) equivalent, so those stay no-ops on
  // any chat thread; Reply and Delete go by capability (targetCanSend / the server), not this.
  function targetIsChat() {
    const th = currentThread || cursorThread();
    return !!(th && (bentoIsChatSource(th.source) || (th.chip != null && th.chip !== "")));
  }

  // Whether the shortcut's target source can take a reply/send at all, from its declaration (spec 003 §4.3,
  // S10/D3). A Google Messages reply is handled earlier (its own box), so this gates the editor-reply path.
  function targetCanSend() {
    const th = currentThread || cursorThread();
    return !!th && bentoCapability(th.source, "reply").tier !== "n/a";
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
    if (keyGoesToMessageBox(e)) return;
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
        // Reply (r) goes where the source can send: the editor, or the chat's own box where it has one.
        // Reply all / Forward (a/f) are email-only, so they stay no-ops on any chat thread.
        if (intent.kind === "reply" && currentThread && UNSENT_BOX_SOURCES.indexOf(currentThread.source) >= 0) {
          focusMessageBox();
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
      showHeld(res);
    } catch (err) { console.warn("Bento: seeding action failures failed", err); }
  }

  function showHeld(res) {
    heldActions = (res && res.held) || [];
    renderHeld();
    listRowEls().forEach(function (row, i) { if (pageThreads[i]) drawHeldOnRow(row, pageThreads[i]); });
  }

  // A reaction lands within seconds or is held, so look every 3 seconds for a while after one. The latest restarts
  // the clock; once it is up the usual poll takes over.
  const REACTION_WATCH_MS = 30000;
  let reactionWatch = null;
  function watchReaction() {
    clearInterval(reactionWatch);
    const until = Date.now() + REACTION_WATCH_MS;
    reactionWatch = setInterval(function () {
      if (Date.now() > until) clearInterval(reactionWatch);
      else {
        pollActionFailures();
        // Once sent, a Gmail reaction can't be changed, so its button goes (a2924).
        const open = currentThread && bentoReactionSet(currentThread.source) === "any" ? [currentThread.thread_id] : [];
        showServerReactions(open).catch(function (err) { console.warn("Bento: rereading the reactions failed", err); });
      }
    }, 3000);
  }

  // Reactions the source refused and the server took back, or has sent for good: show what the open conversation has
  // now (a2902). Only the conversation itself draws them, and nothing else rereads it while it stays open.
  async function showServerReactions(threadIds) {
    const open = currentThread && currentThread.thread_id;
    if (!open || threadIds.indexOf(open) === -1) return;
    const fresh = await getJSON("/api/threads/" + encodeURIComponent(open));
    if (!currentThread || currentThread.thread_id !== open) return;
    const byId = new Map((fresh.messages || []).map(function (m) { return [m.message_id, m]; }));
    const state = function (m) { return JSON.stringify([m.reactions || [], m.react_refusal || ""]); };
    const changed = (currentThread.messages || []).filter(function (m) {
      return byId.has(m.message_id) && state(byId.get(m.message_id)) !== state(m);
    });
    if (!changed.length) return; // a redraw would close a menu he has open
    changed.forEach(function (m) {
      m.reactions = byId.get(m.message_id).reactions;
      m.react_refusal = byId.get(m.message_id).react_refusal;
    });
    setViewMode(viewMode);
  }

  // Poll for actions the source refused (server already rolled Bento back); toast and refresh. Covers Gmail
  // AND the Messenger/Messages mirror (a mute/archive/… the extension couldn't actuate), so the wording is
  // source-neutral -- the failure must surface whatever the source (a2795 M19).
  async function pollActionFailures() {
    try {
      const res = await getJSON("/api/actions/failures?since=" + encodeURIComponent(actionFailureCursor));
      if (res && res.cursor) actionFailureCursor = res.cursor;
      showHeld(res);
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
        const relabels = failures.filter(function (f) { return f.action === "relabel" || f.action === "delabel"; });
        await showServerLabels(relabels.map(function (f) { return f.thread_id; }));
        const reacts = failures.filter(function (f) { return f.action === "react"; });
        // Refused labels and reactions are put right where they show, and loadThreads would leave a search.
        if (!searchMode || relabels.length + reacts.length < n) loadThreads();
        await showServerReactions(reacts.map(function (f) { return f.thread_id; }));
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
        if (d.source === "messages" && !bentoIsNewChat(d.thread_id)) { // Retry and Edit sit under the text itself, not in the mail editor
          showToast(bentoSendTrouble(d.maybe_sent, d.result), "danger");
          return;
        }
        showToast(d.maybe_sent ? bentoSendTrouble(true, d.result) : "Couldn't send: " + (d.result || "unknown error"), "danger", {
          label: d.maybe_sent ? "Open" : "Retry",
          onClick: function () { openDraftById(d.id); },
        });
      });
      loadDrafts(); // a send that went out, or came back, changes what the Drafts row counts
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

