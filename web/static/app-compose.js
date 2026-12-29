// Bento web app — compose and reply editor. Split from app.js by area (a2773). Plain classic script,
// loaded in order with defer; shares one global lexical scope with the other app-*.js
// parts. Shared state is in app-state.js (loaded first).
"use strict";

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
    // Chat (Slack, Messages, Messenger) has no email recipient/subject fields. Messenger replies use the
    // inline chat composer; Slack still uses this overlay. Either way the email fields are hidden for any chat
    // draft defensively.
    const chat = bentoIsChatSource(d.source);
    // Slack and Messenger post into the open tab's conversation; Messages alone is read-only and never sends.
    editorStatus.textContent = d.source === "slack"
      ? "Open this Slack thread in your Slack tab, then Send."
      : d.source === "messenger"
        ? "Sent through your open Messenger tab."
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
    // Messages and Messenger are read-only mirrors: Bento never sends into them. Nothing opens the
    // editor for such a thread, so this only ever guards a stray draft, but refuse it outright.
    if (!bentoSourceCanSend(currentDraft.source)) {
      const label = currentDraft.source === "messenger" ? "Messenger" : "Messages";
      showToast(label + " is read-only — you can't send from Bento.", "danger");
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

  // Send a chat reply (Messenger/Slack) straight through the draft pipeline, no overlay: create the reply
  // draft for the thread (the server prefills the account/recipient), set its body, arm a one-time token and
  // post it to the single send path. Used by the inline chat composer (a2795 live-QE #14); rejects on any
  // failure so the caller can mark its optimistic pending bubble failed.
  async function sendChatReply(threadId, body) {
    const d = await postJSON("/api/drafts", { kind: "reply", thread_id: threadId || "" });
    await postJSON2("PATCH", "/api/drafts/" + d.id, { account: d.account, body: body });
    const armed = await postJSON("/api/drafts/" + d.id + "/arm", {});
    await postJSON("/api/drafts/" + d.id + "/send", { token: armed.token });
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

