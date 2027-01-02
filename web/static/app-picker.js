// Bento web app — label picker and snooze. Split from app.js by area (a2773). Plain classic script,
// loaded in order with defer; shares one global lexical scope with the other app-*.js
// parts. Shared state is in app-state.js (loaded first).
"use strict";

  // --- Label picker --------------------------------------------------------

  function showPickerStatus(kind, message) {
    pickerStatus.textContent = "";
    if (message) pickerStatus.appendChild(buildAlert(kind, "status", message));
  }

  // labelsById is built from the per-account nav tree; a global/customer label (e.g. JPMC) lives in
  // the picker's own `labels` list but not there, so fall back to it to resolve an id to its object.
  function labelLookup(id) {
    return labelsById.get(id) || labels.find(function (l) { return l.id === id; }) || null;
  }

  // The label objects for the server's ids: those already ``held`` where they show, else the catalog's.
  function labelObjects(ids, held) {
    return ids.map(function (id) {
      return (held || []).find(function (l) { return l.id === id; }) || labelLookup(id);
    }).filter(Boolean);
  }

  // A label list with some labels put on and others taken off.
  function relabelled(held, addIds, removeIds) {
    const kept = (held || []).filter(function (l) { return removeIds.indexOf(l.id) === -1; });
    const has = new Set(kept.map(function (l) { return l.id; }));
    return kept.concat(labelObjects(addIds.filter(function (id) { return !has.has(id); })));
  }

  // Put a thread's labels everywhere the UI holds them: its row in the list AND in search results, and, when it
  // is the conversation on screen, each message -- the open thread draws every chip from its messages (a2900).
  // ``labelsOf(message)`` gives one message's labels. The change is tracked like any other action, so a cached or
  // older list painted meanwhile can't bring the old chips back; ``settledAt`` is 0 until the server has it.
  // Returns the tracked change, whose threadIds empty once a newer label change replaces it. The caller redraws.
  function reflectThreadLabels(threadId, labelObjs, labelsOf, settledAt) {
    // Rows never show the system labels (Starred, Sent) that a message carries, and the catalog leaves them out.
    const shown = labelObjs.filter(function (l) { return labelLookup(l.id); });
    const change = { verb: "labels", threadIds: [threadId], labels: shown, settledAt: settledAt };
    trackUnsettled(change);
    applyActionLocally("labels", change.threadIds, shown);
    if (currentThread && currentThread.thread_id === threadId) {
      currentThread.labels = labelObjs;
      (currentThread.messages || []).forEach(function (m) { m.labels = labelsOf(m); });
    }
    return change;
  }

  // Redraw the list and, when it is one of these threads, the open conversation. setViewMode keeps the scroll
  // position and which messages are open.
  function drawThreadLabels(threadIds) {
    applyCurrentView();
    if (currentThread && threadIds.indexOf(currentThread.thread_id) !== -1) {
      renderDetailLabelsBar();
      setViewMode(viewMode);
    }
  }

  // Show the server's answer to a label write: the thread's label union and each message's label ids.
  function reflectServerLabels(threadId, res, held) {
    const perMessage = (res && res.message_labels) || {};
    const labelObjs = labelObjects((res && res.label_ids) || [], held);
    reflectThreadLabels(threadId, labelObjs, function (m) {
      const ids = perMessage[m.message_id];
      return ids ? labelObjects(ids, m.labels) : m.labels;
    }, Date.now());
    return labelObjs;
  }

  // Optimistic + non-blocking (a2853): reflect the net add/remove on ONE target thread at once, WITHOUT
  // touching the server, and record it for the undo toast. The honest write (incl. the server's @-label
  // strip) follows in the background via saveLabelEdits, so a slow Gmail/Messages mirror never leaves
  // the picker modal -- and with it the whole UI -- inert while it lands. Returns the edit: the target, its
  // tracked change, and the labels it had, to put back if the write is refused.
  function reflectLabelsOptimistic(target, addIds, removeIds) {
    const before = target.labels || [];
    const has = new Set(before.map(function (l) { return l.id; }));
    const messagesBefore = new Map();
    target.labels = relabelled(before, addIds, removeIds);
    const change = reflectThreadLabels(target.thread_id, target.labels, function (m) {
      messagesBefore.set(m.message_id, m.labels);
      return relabelled(m.labels, addIds, removeIds);
    }, 0);
    pickerDirty = true;
    addIds.forEach(function (id) { if (!has.has(id)) labelUndoAdded.add(id); });
    removeIds.forEach(function (id) { labelUndoAdded.delete(id); });
    return { target: target, change: change, before: before, messagesBefore: messagesBefore };
  }

  // Write already-reflected edits, each thread in a single request (a2887): the whole conversation, every
  // message, in one server transaction -- so a 1,000-message chat is one round trip, not a thousand. The
  // response reconciles the optimistic view with the honest server state; a thread whose write fails gets its
  // old labels back. An edit that a newer one on the same thread has replaced changes nothing on screen: the
  // newer one's answer will. Never awaited by the UI path (a2853): the picker is already closed, so the page
  // stays clickable while the mirror lands. Resolves to whether every write landed.
  async function saveLabelEdits(edits, addIds, removeIds) {
    const landed = await Promise.all(edits.map(async function (edit) {
      const target = edit.target;
      let res;
      try {
        // postKept (keepalive) so a reload a moment after Apply / Move to can't cancel the write (a2923).
        res = await postKept("/api/threads/" + encodeURIComponent(target.thread_id) + "/labels",
          { add: addIds, remove: removeIds });
      } catch (err) {
        console.warn("Bento: saving a thread's labels failed, putting them back", err);
        if (edit.change.threadIds.length) {
          target.labels = edit.before;
          reflectThreadLabels(target.thread_id, edit.before, function (m) {
            return edit.messagesBefore.has(m.message_id) ? edit.messagesBefore.get(m.message_id) : m.labels;
          }, Date.now());
          drawThreadLabels([target.thread_id]);
        }
        return false;
      }
      if (edit.change.threadIds.length) {
        const drawn = labelIdKey(target.labels);
        target.labels = reflectServerLabels(target.thread_id, res, target.labels);
        if (labelIdKey(target.labels) !== drawn) drawThreadLabels([target.thread_id]);
      }
      return true;
    }));
    return landed.every(Boolean);
  }

  // The labels in a list as one comparable string, whatever their order.
  function labelIdKey(labelObjs) {
    return labelObjs.map(function (l) { return l.id; }).sort().join(",");
  }

  // Gmail refused a label change and the server took it back: show what the server has now, on the open
  // conversation and its rows. A thread with a newer label change still on its way is left to that one's answer,
  // and one that can't be read right now to the change feed.
  async function showServerLabels(threadIds) {
    const pending = new Set();
    unsettledActions.forEach(function (a) {
      if (a.verb === "labels" && !a.settledAt) a.threadIds.forEach(function (id) { pending.add(id); });
    });
    const ids = Array.from(new Set(threadIds)).filter(function (id) { return !pending.has(id); });
    if (!ids.length) return;
    const answers = await Promise.allSettled(ids.map(function (id) {
      return getJSON("/api/threads/" + encodeURIComponent(id));
    }));
    answers.forEach(function (a, i) {
      if (a.status !== "fulfilled") return;
      const byId = new Map((a.value.messages || []).map(function (m) { return [m.message_id, m.labels]; }));
      reflectThreadLabels(ids[i], a.value.labels || [], function (m) {
        return byId.has(m.message_id) ? byId.get(m.message_id) : m.labels;
      }, Date.now());
    });
    drawThreadLabels(ids);
  }

  // Restore every target thread to its pre-picker labels: re-add the originals (incl. the @-labels
  // the server stripped on a customer-label apply) and remove the labels added this session. ``restore`` tells
  // the server so: putting a customer label back must not strip the @-labels put back with it. ONE keepalive
  // request carries every thread, and the server applies them all in one transaction (a3051). The old path sent
  // one POST per thread, and a reload right after Undo severed all but the first few before they reached the
  // server (a2927/a3051): one request can't be torn partway. One thread that fails doesn't fail the rest -- the
  // server reports each. ``undoing`` (Move to) promises the threads whose archive was undone: the rest stay
  // moved, so they get the added labels back.
  async function undoLabelChange(snap, addedIds, undoing) {
    // Apply a batch of {thread_id, add, remove} in one keepalive request; returns {thread_id: landed?}.
    const writeBatch = async function (threads, restore) {
      const landed = {};
      threads.forEach(function (t) { landed[t.thread_id] = false; });
      try {
        // postKept (keepalive) so a reload right after pressing Undo can't cancel the restore (a2923).
        const res = await postKept("/api/threads/labels", { threads: threads, restore: restore });
        ((res && res.results) || []).forEach(function (r) {
          if (r && !r.error) {
            reflectServerLabels(r.thread_id, r);
            landed[r.thread_id] = true;
          }
        });
        drawThreadLabels(threads.map(function (t) { return t.thread_id; }));
        return landed;
      } catch (err) {
        console.warn("Bento: undoing a thread's label change failed", err);
        return landed; // every thread stays marked not-landed, so the caller reports the failure
      }
    };
    const restores = snap.map(function (s) {
      const snapSet = new Set(s.labels);
      const remove = addedIds.filter(function (id) { return !snapSet.has(id); });
      return { thread_id: s.thread_id, add: s.labels, remove: remove };
    });
    const landed = await writeBatch(restores, true);
    let failed = snap.filter(function (s) { return !landed[s.thread_id]; }).length;
    if (undoing) {
      const undone = await undoing;
      const moved = snap.filter(function (s) { return landed[s.thread_id] && !undone.includes(s.thread_id); });
      if (moved.length) {
        const putBack = await writeBatch(moved.map(function (s) {
          return { thread_id: s.thread_id, add: addedIds, remove: [] };
        }), false);
        if (moved.some(function (s) { return !putBack[s.thread_id]; })) {
          showToast("Couldn't put the label back on what stayed moved.", "danger");
        }
      }
      // One that stayed moved and kept its label is as it should be: undoAction has said why.
      failed = snap.filter(function (s) { return !landed[s.thread_id] && undone.includes(s.thread_id); }).length;
    }
    if (failed) {
      showToast("Couldn't undo the label change"
        + (failed < snap.length ? " on " + failed + " of " + snap.length + " conversations" : "") + ".", "danger");
    }
    loadLabels();
    loadFolders(); // restore sidebar label counts (undo re-adds the stripped @-labels)
    if (!searchMode) loadThreads(); // it would leave the search, whose rows already show the undo
  }

  // After the picker closes with changes, offer an undo of the whole session's label edits. ``removed`` is
  // true when labels only came off, so the toast doesn't claim one was put on (a2900).
  function showLabelUndoToast(removed) {
    if (!labelUndoSnapshot) return;
    const snap = labelUndoSnapshot;
    const added = Array.from(labelUndoAdded);
    const msg = labelUndoName ? ((removed ? "Removed label “" : "Labeled “") + labelUndoName + "”") : "Labels updated";
    showToast(msg, "success", { label: "Undo", onClick: function () { undoLabelChange(snap, added); } });
  }

  // The tri-state of a label across the picker's target threads: "on" (every target thread carries
  // it), "off" (none do), "some" (a subset -> the checkbox shows a dash). Drives the Gmail-style
  // indeterminate state. Thread-level now: a label is on a conversation or not, as Gmail treats it.
  function labelTriState(labelId) {
    let have = 0;
    for (let i = 0; i < pickerTargets.length; i++) {
      const t = pickerTargets[i];
      if ((t.labels || []).some(function (l) { return l && l.id === labelId; })) have++;
    }
    if (have === 0) return "off";
    if (have === pickerTargets.length) return "on";
    return "some";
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
    if (!pickerMoveHandler) {
      // Has the user toggled any label away from its initial state? If so the footer swaps the
      // Create-new / Manage-labels links for a single Apply, Gmail-style.
      let touched = false;
      pickerDesiredState.forEach(function (desired, id) {
        if (desired !== pickerInitialState.get(id)) touched = true;
      });
      if (touched) {
        const apply = el("button", "pf-v6-c-button pf-m-link pf-m-inline bento-picker__apply");
        apply.type = "button";
        apply.appendChild(el("span", "pf-v6-c-button__text", "Apply"));
        apply.addEventListener("click", applyPickerChanges);
        pickerFooter.appendChild(apply);
        return;
      }
    }
    pickerFooter.appendChild(pickerFootLink("Create new", showPickerCreate));
    pickerFooter.appendChild(pickerFootLink("Manage labels", openManageLabels));
  }

  // The list/search row a target thread shows in now: the searchResults copy in a search (it can be newer
  // than allThreads there), else the allThreads copy.
  function pickerRowFor(threadId) {
    const lists = searchMode ? [searchResults, allThreads] : [allThreads, searchResults];
    for (let i = 0; i < lists.length; i++) {
      const row = (lists[i] || []).find(function (r) { return r.thread_id === threadId; });
      if (row) return row;
    }
    return null;
  }

  // Remember, per target, the labels its row and (when it is the open conversation) its own copy show right
  // now, so refreshPickerTicks can later tell which source actually CHANGED rather than always trusting one.
  function rememberPickerRows() {
    pickerTargets.forEach(function (t) {
      const row = pickerRowFor(t.thread_id);
      t._rowKey = row ? labelIdKey(row.labels || []) : null;
      const isOpen = currentThread && currentThread.thread_id === t.thread_id;
      t._convKey = isOpen ? labelIdKey(threadLabelObjects(currentThread)) : null;
    });
  }

  // An open picker snapshots each target thread's labels once (openLabelPicker). If a label is then added or
  // removed elsewhere -- another device, Gmail, the change feed -- and fresh data lands under it, the ticks and
  // the Apply diff would still be against the stale snapshot (a2923). Re-sync each target to the labels the page
  // now holds: a label Scott hasn't touched follows the new state (both initial and desired); one he HAS touched
  // keeps his choice and moves only its initial, so Apply sends nothing if the server now agrees with him and
  // sends his change if it doesn't; the undo snapshot tracks what was really there before his change. Does
  // nothing when the picker is hidden; redraws only on a change, keeping the filter, scroll and focus.
  function refreshPickerTicks() {
    if (labelPickerView.hidden) return;
    pickerTargets.forEach(function (t, i) {
      // Adopt whichever source actually CHANGED since we last looked -- a plain list reload refreshes the row
      // but not currentThread, while an unrelated repaint must not let an older row flip the ticks back. The
      // row never carries system labels (Starred, Sent), so when it is the one that changed, keep the target's
      // own system labels (the ones labelLookup can't resolve) alongside it. A target whose neither source
      // moved is left alone.
      const row = pickerRowFor(t.thread_id);
      const rowKey = row ? labelIdKey(row.labels || []) : null;
      const isOpen = !!(currentThread && currentThread.thread_id === t.thread_id);
      const convObjs = isOpen ? threadLabelObjects(currentThread) : null;
      const convKey = isOpen ? labelIdKey(convObjs) : null;
      let fresh = null;
      if (row && rowKey !== t._rowKey) {
        const sys = (t.labels || []).filter(function (l) { return !labelLookup(l.id); });
        fresh = (row.labels || []).slice().concat(sys);
      } else if (isOpen && convKey !== t._convKey) {
        fresh = convObjs;
      }
      t._rowKey = rowKey;
      t._convKey = convKey;
      if (!fresh) return;
      t.labels = fresh;
      // Undo must restore what was really there before HIS change, not the older open-time state.
      if (labelUndoSnapshot && labelUndoSnapshot[i]) {
        labelUndoSnapshot[i].labels = fresh.map(function (l) { return l.id; });
      }
    });
    // "Move to" has no checkboxes, but its targets and undo snapshot still needed the refresh above.
    if (pickerMoveHandler) return;
    let changed = false;
    pickerDesiredState.forEach(function (desired, id) {
      const was = pickerInitialState.get(id);
      const now = labelTriState(id);
      if (now === was) return; // the label he created a moment ago (initial off, not on any target) stays put
      pickerInitialState.set(id, now);
      if (desired === was) pickerDesiredState.set(id, now); // untouched -> follow the new state
      changed = true; // a touched label keeps its desired choice; only its initial (and so the footer) moved
    });
    if (changed) redrawPickerKeepingPlace();
  }

  // Redraw the picker list after a tick refresh without losing Scott's place: the type-ahead filter survives
  // because renderPicker reads pickerFilter, and the filter field lives outside the list so its own focus is
  // kept; only the list scroll and a focused row checkbox, which renderPicker rebuilds, are restored here. The
  // "Create new" form is left alone (renderPicker never touches it).
  function redrawPickerKeepingPlace() {
    const scrollTop = pickerListEl.scrollTop;
    const active = document.activeElement;
    const focusId = active && active.id && active.id.indexOf("pick-") === 0 ? active.id : null;
    renderPicker();
    pickerListEl.scrollTop = scrollTop;
    if (focusId) {
      const again = document.getElementById(focusId);
      if (again && again.focus) again.focus();
    }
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

  // Commit the deferred toggles: the net set of labels turned on (add) and off (remove). Optimistic +
  // non-blocking (a2853 + a2887): reflect the change and the undo on the target threads now, close the
  // picker at once so the UI is never inert, then write each thread to the server in ONE request in the
  // background and reconcile the spine and list only once it lands. We snapshot the targets because
  // pickerTargets is reused when the picker reopens for another thread.
  function applyPickerChanges() {
    const add = [];
    const remove = [];
    pickerDesiredState.forEach(function (desired, id) {
      if (desired === pickerInitialState.get(id)) return;
      if (desired === "on") add.push(id);
      else if (desired === "off") remove.push(id);
    });
    if (!add.length && !remove.length) { closeOverlay(labelPickerView); return; }
    // Name the undo toast after the first label added (or removed, if nothing was added).
    const named = labelLookup(add.length ? add[0] : remove[0]);
    if (named) labelUndoName = named.name || named.path || "";
    showPickerStatus("success", "");
    const targets = pickerTargets.slice();
    const edits = targets.map(function (t) { return reflectLabelsOptimistic(t, add, remove); });
    showLabelUndoToast(!add.length);
    pickerDirty = false; // we own the reconcile below; don't let closeOverlay run it a second time
    // Close BEFORE the list redraw (a2923): drawThreadLabels -> applyCurrentView -> refreshPickerTicks would
    // otherwise re-sync the still-open picker against our own optimistic change and corrupt the undo snapshot.
    closeOverlay(labelPickerView);
    drawThreadLabels(targets.map(function (t) { return t.thread_id; }));
    saveLabelEdits(edits, add, remove).then(function (landed) {
      if (!landed) showToast("Couldn't update those labels — restored.", "danger");
      loadLabels();
      loadFolders();
      if (!searchMode) loadThreads(); // it would leave the search, whose rows already show the change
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
    // Optimistic + non-blocking (a2853 + a2887): apply the chosen label to the targets locally, close the
    // picker at once, and write each thread in one background request. The move handler (archive) is itself
    // optimistic, so the whole "Move to" step reacts immediately instead of freezing behind the modal.
    const targets = pickerTargets.slice();
    const edits = targets.map(function (t) { return reflectLabelsOptimistic(t, [label.id], []); });
    labelUndoName = labelUndoName || label.name || label.path || "";
    const saved = saveLabelEdits(edits, [label.id], []);
    const move = {
      saved: saved,
      snap: labelUndoSnapshot,
      added: Array.from(labelUndoAdded),
      name: labelUndoName,
    };
    const handler = pickerMoveHandler;
    pickerDirty = false;      // suppress the generic label-undo toast; the move shows its own combined one
    pickerMoveHandler = null;
    closeOverlay(labelPickerView);
    saved.then(function (landed) {
      loadLabels();
      loadFolders();
      if (landed) return;
      showToast("Couldn't move to that label — restored.", "danger");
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

  // One picker target per conversation, from labels the UI ALREADY holds -- the open conversation's messages, or
  // the row's own label union -- so the picker opens instantly without fetching any message bodies (a2887).
  function pickerTargetsFor(threadIds) {
    return threadIds.map(function (id) {
      if (currentThread && currentThread.thread_id === id) {
        return { thread_id: id, account: currentThread.account || "", labels: threadLabelObjects(currentThread) };
      }
      const row = pickerRowFor(id) || {};
      return { thread_id: id, account: row.account || "", labels: (row.labels || []).slice() };
    });
  }

  // The account every target shares, or "" for a mixed set.
  function sharedAccount(targets) {
    const accounts = new Set(targets.map(function (t) { return t.account; }).filter(Boolean));
    return accounts.size === 1 ? Array.from(accounts)[0] : "";
  }

  function doMoveTo(threadIds) {
    const ids = (threadIds || []).slice();
    if (!ids.length) return;
    const targets = pickerTargetsFor(ids);
    openLabelPicker(targets, {
      account: sharedAccount(targets),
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
          onUndoExtra: function (undoing) {
            // After the Move's own label write: overtaken by it, the restore would leave the label on (a2929).
            move.saved.then(function () { undoLabelChange(move.snap, move.added, undoing); });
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

  // Open the picker for an explicit set of target threads. Each target is
  // { thread_id, account, labels: [labelObj] } -- the labels the caller already holds (the open
  // conversation's, or a list row's own), so the picker never fetches message bodies to open.
  // The picker redraws the list and the open conversation itself.
  function openLabelPicker(targets, opts) {
    opts = opts || {};
    pickerTargets = targets || [];
    pickerMoveHandler = opts.moveTo || null;
    pickerAnchor = opts.anchor || null;
    // Scope the list to the target thread's account's labels (Gmail labels are per-account); fall
    // back to the full list when the account is unknown or absent from the nav (e.g. a mixed set).
    pickerLabels = pickerLabelsForAccount(opts.account || "");
    const pickerTitleEl = document.getElementById("picker-title");
    if (pickerTitleEl) pickerTitleEl.textContent = pickerMoveHandler ? "Move to:" : "Label as:";
    pickerDirty = false;
    // Snapshot each target thread's original labels so an undo can restore them (incl. @-labels the
    // server strips when a customer label is applied).
    labelUndoSnapshot = pickerTargets.map(function (t) {
      return { thread_id: t.thread_id, account: t.account, labels: (t.labels || []).map(function (l) { return l.id; }) };
    });
    labelUndoAdded = new Set();
    labelUndoName = "";
    // Remember each target's row / open-conversation label keys so refreshPickerTicks can later spot which
    // source changed under an open picker (a2923).
    rememberPickerRows();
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

  // From a list row: open the picker straight from the row's OWN labels -- no thread fetch, so a
  // 1,000-message chat opens as fast as a short one (a2887).
  function openLabelPickerForThreadRow(thread, anchor) {
    openLabelPicker([{
      thread_id: thread.thread_id,
      account: thread.account || "",
      labels: (thread.labels || []).slice(),
    }], { anchor: anchor || null, account: thread.account || "" });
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
