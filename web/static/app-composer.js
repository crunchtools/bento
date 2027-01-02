// Bento web app — the message box at the foot of an open chat, and the words in it not sent yet (a2915). Plain
// classic script, loaded in order with defer; shares one global lexical scope with the other app-*.js parts.
"use strict";

  // What Scott types must outlive whatever the page does. The box on screen stays where it is while the conversation
  // is redrawn around it, and its words are kept here per conversation and saved as a draft as he types, so they are
  // still there after another conversation, a reload, or a send that failed.
  // thread id -> {tid, text, target, draftId, dirty, timer, saving, sent}. ``target`` is the message a reply answers.
  const unsentByThread = {};
  const unsentOrder = []; // thread ids, least-recently-touched first, so a long session's map stays bounded (LRU)
  const UNSENT_SAVE_MS = 700;
  const UNSENT_RETRY_MS = 5000;
  const UNSENT_MAX = 50; // boxes kept in memory; beyond this the oldest empty ones are evicted
  const UNSENT_BOX_SOURCES = ["messages", "messenger", "linkedin"]; // the chats answered in a box of their own
  let messageBox = null; // the box on screen: {tid, node, input, shown, redraw}

  function unsentIn(tid) {
    if (!unsentByThread[tid]) {
      unsentByThread[tid] = { tid: tid, text: "", target: null, draftId: 0, dirty: false, timer: 0, saving: null, sent: false };
    }
    const at = unsentOrder.indexOf(tid);
    if (at !== -1) unsentOrder.splice(at, 1);
    unsentOrder.push(tid);
    // Cap the map: when over UNSENT_MAX, forget the least-recently-touched boxes that hold nothing worth keeping.
    // The size is read once (not per iteration) and we make a single pass from the front, so this stays O(n).
    let over = Object.keys(unsentByThread).length - UNSENT_MAX;
    for (let i = 0; over > 0 && i < unsentOrder.length; ) {
      const old = unsentOrder[i];
      if (old === tid || unsentWorthKeeping(old)) { i += 1; continue; } // never evict the box we just touched
      clearTimeout(unsentByThread[old].timer);
      delete unsentByThread[old];
      unsentOrder.splice(i, 1); // remove at the known index; the next entry shifts into place
      over -= 1;
    }
    return unsentByThread[tid];
  }

  // Forget a box's words entirely, from the map and the LRU order.
  function removeUnsent(tid) {
    if (unsentByThread[tid]) clearTimeout(unsentByThread[tid].timer);
    delete unsentByThread[tid];
    const at = unsentOrder.indexOf(tid);
    if (at !== -1) unsentOrder.splice(at, 1);
  }

  // Words worth keeping in memory: the box is on screen, they are being typed or saved, or a draft holds them.
  function unsentWorthKeeping(tid) {
    const un = unsentByThread[tid];
    if (!un) return false;
    return (messageBox && messageBox.tid === tid) || un.dirty || !!un.saving || !!un.draftId || !!un.text.trim();
  }

  // Change what is waiting in a conversation's box ({text} or {target}), show it, and save it shortly.
  function changeUnsent(tid, change) {
    const un = Object.assign(unsentIn(tid), change);
    un.dirty = true;
    saveUnsentIn(un, UNSENT_SAVE_MS);
    redrawMessageBox(tid);
  }

  // Not put off by more typing, so a long message is saved along the way.
  function saveUnsentIn(un, ms) {
    if (!un.timer && !un.sent) un.timer = setTimeout(saveUnsent, ms, un);
  }

  // Save it now. One save at a time for each box; a failed one is tried again until it lands.
  async function saveUnsent(un) {
    clearTimeout(un.timer);
    un.timer = 0;
    if (un.saving) await un.saving;
    if (!un.dirty || un.sent) return;
    un.saving = storeUnsent(un).catch(function (err) {
      console.warn("Bento: saving an unsent message failed", err);
      un.dirty = true;
      saveUnsentIn(un, UNSENT_RETRY_MS);
    });
    await un.saving;
    un.saving = null;
    if (!unsentWorthKeeping(un.tid)) removeUnsent(un.tid); // a box emptied then saved away holds nothing
  }

  // Make the server's draft hold exactly these words, or be gone when the box is empty. Throws when it can't.
  async function storeUnsent(un) {
    un.dirty = false;
    if (!un.text.trim()) {
      if (!un.draftId) return;
      await deleteDraft(un.draftId);
      un.draftId = 0;
      loadDrafts();
      return;
    }
    const fields = { body: un.text, reply_to_message_id: un.target ? un.target.smid : "" };
    let saved = null;
    if (un.draftId) {
      try {
        saved = await postJSON2("PATCH", "/api/drafts/" + un.draftId, fields);
      } catch (err) {
        if (!/HTTP (404|409)/.test(err && err.message)) throw err;
        un.draftId = 0; // sent or discarded elsewhere: these words get a draft of their own
      }
    }
    if (!un.draftId) {
      const draft = await postJSON("/api/drafts", { kind: unsentKind(un.tid), thread_id: un.tid });
      un.draftId = draft.id;
      bubbledDrafts.add(draft.id);
      saved = await postJSON2("PATCH", "/api/drafts/" + un.draftId, fields);
      loadDrafts();
    }
    if (saved.body !== fields.body || saved.reply_to_message_id !== fields.reply_to_message_id) {
      throw new Error("the draft holds something else");
    }
  }

  // A text goes out as a new message into its conversation, every other chat's as a reply.
  function unsentKind(tid) { return tid.indexOf("messages:") === 0 ? "compose" : "reply"; }

  // Whether ``d`` is words typed in a chat's own box: nothing has happened to it since.
  function isUnsentInBox(d) {
    return !!d.thread_id && UNSENT_BOX_SOURCES.indexOf(d.source) >= 0 && d.kind === unsentKind(d.thread_id)
      && d.state === "draft" && !d.result && !d.maybe_sent && !!(d.body || "").trim();
  }

  // Put a draft from before this page was loaded, or from another device, back in the box it was typed in. True when
  // its words are there. Never over others, and never one this page already had: a stale list would bring it back.
  function takeBackUnsent(d) {
    const un = unsentIn(d.thread_id);
    if (un.draftId === d.id) return true;
    const editing = currentDraft && currentDraft.id === d.id;
    if (!isUnsentInBox(d) || editing || un.text || un.draftId || bubbledDrafts.has(d.id)) return false;
    bubbledDrafts.add(d.id);
    un.text = d.body;
    un.draftId = d.id;
    if (d.reply_to_message_id && !un.target) un.target = { smid: d.reply_to_message_id };
    redrawMessageBox(d.thread_id);
    return true;
  }

  function restoreUnsent(tid) {
    draftsNeeding.forEach(function (d) { if (d.thread_id === tid && isUnsentInBox(d)) takeBackUnsent(d); });
  }

  // He discarded this draft: its words leave the box too.
  function forgetUnsent(draftId) {
    Object.keys(unsentByThread).forEach(function (tid) {
      if (unsentByThread[tid].draftId !== draftId) return;
      removeUnsent(tid);
      redrawMessageBox(tid);
    });
  }

  // The id of the draft holding these words, ready to send. Throws when they couldn't be saved.
  async function storeForSending(un) {
    if (un.saving) await un.saving;
    await storeUnsent(un);
    return un.draftId;
  }

  // Words that couldn't even be saved go back in their box, before anything typed since, and are saved from there.
  function giveBackUnsent(un) {
    const now = unsentIn(un.tid);
    const since = now.text.trim();
    if (!now.draftId) now.draftId = un.draftId;
    changeUnsent(un.tid, { text: un.text + (since ? "\n" + since : ""), target: now.target || un.target });
    showToast("Couldn't send that message. It's back in the box.", "danger");
  }

  function unsavedUnsent() {
    return Object.keys(unsentByThread).map(function (tid) { return unsentByThread[tid]; })
      .filter(function (un) { return un.dirty || un.saving; });
  }

  // Leaving the page: save at once, and have the browser ask first if some words have nowhere else to be.
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") unsavedUnsent().forEach(saveUnsent);
  });
  window.addEventListener("beforeunload", function (e) {
    if (unsavedUnsent().some(function (un) { return un.text.trim(); })) e.preventDefault();
  });

  // --- The box on screen -----------------------------------------------------

  function redrawMessageBox(tid) {
    if (messageBox && messageBox.tid === tid) messageBox.redraw();
  }

  // The box to leave in place while the open conversation is redrawn: taking it out, even to put it straight back,
  // drops the cursor and any word half composed, and swallows a click on Send.
  function messageBoxToKeep() {
    const here = messageBox && currentThread && messageBox.tid === currentThread.thread_id
      && messageBox.node.parentNode === detailContent;
    return here ? messageBox.node : null;
  }

  function focusMessageBox() {
    if (messageBox) messageBox.input.focus();
  }

  // A key pressed on the page while the open chat's box holds words or a quote is the rest of that message, never a
  // shortcut: an "e" would archive the chat and a "#" delete it (a2914). Moving the cursor to the box as the key goes
  // down makes the letter land there. True when the key was for the box.
  function keyGoesToMessageBox(e) {
    if (e.ctrlKey || e.metaKey || e.altKey || !messageBoxToKeep()) return false;
    const un = unsentIn(messageBox.tid);
    if (!un.target && !un.text.trim()) return false;
    const onButton = e.target && (e.target.tagName === "BUTTON" || e.target.tagName === "A");
    if (e.key.length === 1 && !(onButton && e.key === " ")) focusMessageBox();
    return true;
  }

  // Answer one message: say so above the box, and let him type.
  function replyInBox(tid, target) {
    changeUnsent(tid, { target: target });
    focusMessageBox();
  }

  function messageSnippet(m) {
    return (m.snippet || (m.body_text || "").slice(0, 80) || "").trim();
  }

  // A conversation's message box: Enter sends, Shift+Enter starts a new line. ``look``: {css, label, placeholder,
  // title, above (what stands over the box, if anything), send(un)}.
  function drawMessageBox(tid, look) {
    const node = el("div", look.css);
    const input = el("textarea", look.css + "__input");
    input.rows = 1;
    input.placeholder = look.placeholder;
    input.setAttribute("aria-label", look.label);
    const box = { tid: tid, node: node, input: input, shown: "", redraw: redraw };
    let quoteBar = null;
    let quotedNow = null;
    // Words can reach the box without an input event (dictation, a browser extension): take those too.
    function readBox() {
      if (input.value === box.shown) return;
      box.shown = input.value;
      changeUnsent(tid, { text: input.value });
    }
    function redraw() {
      readBox();
      const un = unsentIn(tid);
      if (input.value !== un.text) input.value = un.text;
      box.shown = un.text;
      if (un.target === quotedNow) return;
      if (quoteBar) quoteBar.remove();
      quotedNow = un.target;
      // The "Replying to <snippet>" bar above the box, with an × to go back to a plain message (a2795 M04).
      if (quotedNow) {
        quoteBar = el("div", "bento-chatcompose__replybar");
        quoteBar.appendChild(el("span", "bento-chatcompose__replylabel", "Replying to"));
        const answered = ((currentThread && currentThread.messages) || []).find(function (m) { return bareMessageId(m) === quotedNow.smid; });
        quoteBar.appendChild(el("span", "bento-chatcompose__replysnippet",
          quotedNow.snippet || (answered && messageSnippet(answered)) || "message"));
        const cancel = el("button", "bento-chatcompose__replycancel");
        cancel.type = "button";
        cancel.setAttribute("aria-label", "Cancel reply");
        cancel.appendChild(el("span", "bento-icon", "×"));
        cancel.addEventListener("click", function () { changeUnsent(tid, { target: null }); });
        quoteBar.appendChild(cancel);
      } else {
        quoteBar = null;
      }
      if (quoteBar) node.insertBefore(quoteBar, node.firstChild);
    }
    // The words leave the box for the send, which from here on is the only one to save them.
    function submit() {
      readBox();
      const un = unsentIn(tid);
      if (!un.text.trim()) return;
      clearTimeout(un.timer);
      un.sent = true;
      un.text = un.text.trim();
      removeUnsent(tid);
      redraw();
      look.send(un);
    }
    input.addEventListener("input", readBox);
    input.addEventListener("keydown", function (e) {
      if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
      e.preventDefault();
      submit();
    });
    const button = el("button", "pf-v6-c-button pf-m-primary " + look.css + "__send");
    button.type = "button";
    button.title = look.title || "";
    button.appendChild(el("span", "pf-v6-c-button__text", "Send"));
    button.addEventListener("click", function () {
      submit();
      input.focus(); // he may go on typing, and on the button those letters would be shortcuts (a2914)
    });
    const row = el("div", look.css + "__row");
    row.appendChild(input);
    row.appendChild(button);
    if (look.above) node.appendChild(look.above);
    node.appendChild(row);
    messageBox = box;
    restoreUnsent(tid);
    redraw();
    return node;
  }

  // The box under a Messenger or LinkedIn conversation. What he sends shows at once as a pending bubble (a2795
  // live-QE #14), then goes the one way out: its draft, a one-time token, the queue.
  function chatComposer(tid) {
    return drawMessageBox(tid, { css: "bento-chatcompose", label: "Message", placeholder: "Message…", send: sendFromBox });
  }

  async function sendFromBox(un) {
    const entry = { id: "pending:" + Date.now(), body: un.text, ts: Date.now() / 1000 };
    (pendingByThread[un.tid] = pendingByThread[un.tid] || []).push(entry);
    redrawOpenThread(un.tid);
    detailContent.scrollTop = detailContent.scrollHeight;
    try {
      // Kept on the bubble: a failure that comes back later is matched to it by this, and Retry and Edit act on it.
      entry.draftId = await storeForSending(un);
    } catch (err) {
      console.warn("Bento: chat send failed", err);
      removePending(entry);
      giveBackUnsent(un);
      redrawOpenThread(un.tid);
      return;
    }
    try {
      await retryChatDraft(entry.draftId);
    } catch (err) {
      console.warn("Bento: chat send failed", err);
      entry.failed = true;
      showToast("Couldn't send that message.", "danger");
      redrawOpenThread(un.tid);
    }
  }

  function redrawOpenThread(tid) {
    if (currentThread && currentThread.thread_id === tid) redrawInPlace();
  }
