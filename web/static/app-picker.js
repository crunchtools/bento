// Bento web app — label picker and snooze. Split from app.js by area (a2773). Plain classic script,
// loaded in order with defer; shares one global lexical scope with the other app-*.js
// parts. Shared state is in app-state.js (loaded first).
"use strict";

  // --- Label picker --------------------------------------------------------

  function showPickerStatus(kind, message) {
    pickerStatus.textContent = "";
    if (message) pickerStatus.appendChild(buildAlert(kind, "status", message));
  }

  // Reflect an add/remove of one label on the given target messages at once (optimistic), and record it
  // for the undo toast -- WITHOUT touching the server. The write follows in the background via
  // writeLabelChanges, so a slow Gmail/Messages mirror never leaves the picker modal (and with it the
  // whole UI) inert while it lands (a2853).
  function reflectLabelChange(messages, labelId, add) {
    // labelsById is built from the per-account nav tree; a global/customer label (e.g. JPMC) lives in the
    // picker's own `labels` list but not there, so fall back to it to name the undo toast and the chip.
    const lab = labelsById.get(labelId) || labels.find(function (l) { return l.id === labelId; });
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (!m || m.message_id == null) continue;
      const has = (m.labels || []).some(function (l) { return l && l.id === labelId; });
      if (add && !has && lab) m.labels = (m.labels || []).concat([lab]);
      else if (!add && has) m.labels = (m.labels || []).filter(function (l) { return !(l && l.id === labelId); });
    }
    pickerDirty = true;
    // Track the session's net adds (for undo) and a name for the toast.
    if (add) {
      labelUndoAdded.add(labelId);
      if (lab) labelUndoName = lab.name || lab.path || "";
    } else {
      labelUndoAdded.delete(labelId);
    }
  }

  // Write the already-reflected label changes to the server in the background. Each POST returns the
  // message's full label_ids (the server strips @-labels when a customer label goes on), so reconcile each
  // target from its answer -- the honest server state follows the optimistic one. Never awaited by the UI
  // path: the picker is already closed, so the page stays clickable while the mirror lands (a2853).
  async function writeLabelChanges(messages, changes) {
    for (let c = 0; c < changes.length; c++) {
      const body = changes[c].add ? { add: [changes[c].id] } : { remove: [changes[c].id] };
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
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
    const ordered = pickerLabels
      .filter(function (l) {
        return !q || String(l.path || l.name || "").toLowerCase().indexOf(q) !== -1;
      })
      .sort(function (a, b) {
        return String(a.path || a.name || "").localeCompare(String(b.path || b.name || ""));
      });

    if (!pickerLabels.length) {
      pickerListEl.appendChild(el("p", "bento-note", "No labels yet. Create one below."));
    } else if (q && !ordered.length) {
      pickerListEl.appendChild(el("p", "bento-note", "No labels match “" + pickerFilter + "”."));
    }

    ordered.forEach(function (label) {
      const name = label.path || label.name || "";
      // A Bento-only label (no Gmail source for this account) never mirrors to Gmail; mark it so. A
      // mirror-pending label has a Gmail source but no learned id yet (empty in Gmail) -- applying it
      // stays local until it has mail -- so mark that too.
      const bentoOnly = !!label.local_only;
      const mirrorPending = !bentoOnly && !!label.mirror_pending;
      // "Move to" mode: each label is a single click that applies it AND archives, Gmail-style.
      if (pickerMoveHandler) {
        const rowBtn = el("button", "bento-picker__row bento-picker__row--move");
        rowBtn.type = "button";
        rowBtn.appendChild(el("span", "bento-picker__name", name));
        if (bentoOnly) markBentoOnly(rowBtn);
        else if (mirrorPending) markMirrorPending(rowBtn);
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
      if (bentoOnly) markBentoOnly(row);
      else if (mirrorPending) markMirrorPending(row);
      pickerListEl.appendChild(row);
    });
    renderPickerFooter();
  }

  // Tag a picker row as Bento-only: a muted "· Bento only" suffix plus a tooltip, so Scott sees the
  // label won't appear in Gmail. Unobtrusive and non-blocking — the label still applies.
  function markMirrorPending(rowEl) {
    rowEl.appendChild(el("span", "bento-picker__hint", "· won't reach Gmail until it has mail"));
    rowEl.title = "This Gmail label is empty, so Bento can't learn its id yet — applying it tags the "
      + "thread in Bento and will reach Gmail once the label has mail.";
  }

  function markBentoOnly(rowEl) {
    rowEl.appendChild(el("span", "bento-picker__hint", "· Bento only"));
    rowEl.title = "Bento-only label — applying it tags the thread in Bento but won't appear in Gmail.";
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
  function applyPickerChanges() {
    const changes = [];
    pickerDesiredState.forEach(function (desired, id) {
      if (desired === pickerInitialState.get(id)) return;
      if (desired === "on") changes.push({ id: id, add: true });
      else if (desired === "off") changes.push({ id: id, add: false });
    });
    if (!changes.length) { closeOverlay(labelPickerView); return; }
    showPickerStatus("success", "");
    // Optimistic + non-blocking (a2853): reflect the toggles and the undo on the targets now, close the
    // picker at once so the UI is never inert, then write to the server in the background and reconcile the
    // spine and list only once it lands. We snapshot the targets because pickerMessages is reused when the
    // picker reopens for another thread.
    const targets = pickerMessages.slice();
    changes.forEach(function (c) { reflectLabelChange(targets, c.id, c.add); });
    if (typeof pickerOnApplied === "function") pickerOnApplied();
    showLabelUndoToast();
    pickerDirty = false; // we own the reconcile below; don't let closeOverlay run it a second time
    closeOverlay(labelPickerView);
    writeLabelChanges(targets, changes).then(function () {
      loadLabels();
      loadFolders();
      if (searchMode) applyCurrentView(); else loadThreads();
    }).catch(function (err) {
      console.warn("Bento: label apply failed", err);
      showToast("Couldn't update those labels — restored.", "danger");
      loadLabels();
      loadFolders();
      loadThreads();
    });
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
  function pickMoveLabel(label) {
    showPickerStatus("success", "");
    // Optimistic + non-blocking (a2853): apply the chosen label locally, close the picker at once, and
    // write it in the background. The move handler (archive) is itself optimistic, so the whole "Move to"
    // step reacts immediately instead of freezing the UI behind the modal while the mirror lands.
    const targets = pickerMessages.slice();
    reflectLabelChange(targets, label.id, true);
    const move = {
      snap: labelUndoSnapshot,
      added: Array.from(labelUndoAdded),
      name: labelUndoName || label.name || label.path || "",
    };
    const handler = pickerMoveHandler;
    pickerDirty = false;      // suppress the generic label-undo toast; the move shows its own combined one
    pickerMoveHandler = null;
    closeOverlay(labelPickerView);
    writeLabelChanges(targets, [{ id: label.id, add: true }]).then(function () {
      loadLabels();
      loadFolders();
    }).catch(function (err) {
      console.warn("Bento: move label apply failed", err);
      showToast("Couldn't move to that label — restored.", "danger");
      loadLabels();
      loadFolders();
      loadThreads();
    });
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
    const set = new Set(ids);
    // Local-first (#121 step 9): the row leaves the list the moment Scott picks a time -- before the POST.
    // We hide it through snoozePendingIds (the view filters these out) rather than removing it from
    // allThreads, so a refusal just clears the id and the row reappears in its canonical place, and
    // overlapping snoozes never disturb each other's order -- no snapshot, no index math.
    ids.forEach(function (id) { snoozePendingIds.add(id); });
    applyCurrentView();
    showToast("Snoozed until " + snoozeWhenText(when), "success",
      { label: "Undo", onClick: function () { doUnsnooze(ids); } });
    postJSON("/api/snooze", { thread_ids: ids, until: when.toISOString() }).then(function () {
      // Confirmed: drop the rows for good, and leave the open conversation only now, so a refusal keeps it.
      allThreads = allThreads.filter(function (t) { return !set.has(t.thread_id); });
      ids.forEach(function (id) { snoozePendingIds.delete(id); });
      if (currentThread && set.has(currentThread.thread_id)) exitThread();
      applyCurrentView();
      loadFolders();
    }).catch(function (err) {
      console.warn("Bento: snooze failed", err);
      ids.forEach(function (id) { snoozePendingIds.delete(id); });
      applyCurrentView();
      loadFolders();
      showToast("Couldn't snooze that conversation.", "danger");
    });
  }
  function doUnsnooze(ids) {
    closeSnoozePicker();
    // Undo of a still-pending snooze, or unsnooze of a snoozed one: either way these must no longer be hidden.
    ids.forEach(function (id) { snoozePendingIds.delete(id); });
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
    const threadOf = new Map(); // message id -> its thread, for Undo
    // Scope the picker to one account when every target shares it; a mixed set falls back to all labels.
    const accounts = new Set();
    if (currentThread && ids.length === 1 && currentThread.thread_id === ids[0]) {
      messages = currentThread.messages || [];
      messages.forEach(function (m) { threadOf.set(m.message_id, ids[0]); });
      if (currentThread.account) accounts.add(currentThread.account);
    } else {
      for (let i = 0; i < ids.length; i++) {
        try {
          const d = await getJSON("/api/threads/" + encodeURIComponent(ids[i]));
          messages = messages.concat(d.messages || []);
          (d.messages || []).forEach(function (m) { threadOf.set(m.message_id, ids[i]); });
          if (d && d.account) accounts.add(d.account);
        } catch (e) { console.warn("Bento: skipping a thread that could not be loaded", e); }
      }
    }
    if (!messages.length) { showToast("Couldn't move that conversation.", "danger"); return; }
    openLabelPicker(messages, null, {
      account: accounts.size === 1 ? Array.from(accounts)[0] : "",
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
          onUndoExtra: function (undone) {
            undoLabelChange(move.snap.filter(function (s) { return undone.includes(threadOf.get(s.id)); }), move.added);
          },
        });
        if (currentThread) exitThread();
      },
    });
  }

  // The labels the picker offers for a target account: this account's own labels (its Gmail labels plus
  // any Bento label its mail carries, each keeping its local_only / mirror_pending flag) UNION every
  // Bento-only label (one no Gmail account claims, applicable anywhere incl. a brand-new one). Only
  // ANOTHER Gmail account's labels are hidden, and only from a Gmail target: a chat-source target
  // (Messenger, Google Messages, Slack, LinkedIn) is offered EVERY label -- Gmail labels included, each
  // applied Bento-locally there like its chat labels -- so a chat can be filed under a personal Gmail
  // label. An empty/unknown account (a mixed-target move) still gets only the Bento-only labels.
  function pickerLabelsForAccount(account) {
    const own = new Map(); // id -> this account's flagged label
    let acct = null;
    if (account) {
      acct = (nav.accounts || []).find(function (a) { return a.address === account; });
      (acct && acct.labels ? acct.labels : []).forEach(function (l) { own.set(l.id, l); });
    }
    // A chat source carries any label Bento-locally, so it hides nothing: every label is offered.
    const isChat = !!(acct && bentoIsChatSource(acct.kind));
    // A label a Gmail account sources (local_only false in some account) is that account's own; every
    // other label is Bento-only and belongs in every picker.
    const gmailOwned = new Set();
    (nav.accounts || []).forEach(function (a) {
      (a.labels || []).forEach(function (l) { if (!l.local_only) gmailOwned.add(l.id); });
    });
    return labels
      .filter(function (l) { return isChat || own.has(l.id) || !gmailOwned.has(l.id); })
      .map(function (l) {
        if (own.has(l.id)) return own.get(l.id);
        // A label this target doesn't source -- a Gmail label offered to a chat, or a Bento-only
        // label anywhere -- is applied Bento-locally here.
        return Object.assign({}, l, { local_only: true });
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
    // Scope the list to the target thread's account's labels (Gmail labels are per-account); fall
    // back to the full list when the account is unknown or absent from the nav (e.g. a mixed set).
    pickerLabels = pickerLabelsForAccount(opts.account || "");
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
    pickerLabels.forEach(function (l) {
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
    }, { anchor: anchor || null, account: thread.account || (detail && detail.account) || "" });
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
    // A brand-new label has no Gmail source yet, so it's Bento-only until the mirror learns it.
    created.local_only = true;
    labels.push(created);
    if (pickerLabels !== labels) pickerLabels.push(created);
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

// Test-only surface (node); the browser never sees it, same guard as app-thread.js.
if (typeof module !== "undefined" && module.exports) {
  module.exports = { pickerLabelsForAccount };
}
