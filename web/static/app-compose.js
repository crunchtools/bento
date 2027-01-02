// Bento web app — compose and reply editor. Split from app.js by area (a2773). Plain classic script,
// loaded in order with defer; shares one global lexical scope with the other app-*.js
// parts. Shared state is in app-state.js (loaded first).
"use strict";

  // --- Compose / reply editor ----------------------------------------------
  // A draft is created server-side at once and autosaved as Scott types. It only ever LEAVES by
  // the Send button, which arms a one-time token and posts it to the single send path.

  let currentDraft = null;
  let editorSaveTimer = null; // set while the editor holds words the server doesn't have yet
  const EDITOR_RETRY_MS = 5000;
  // True from the moment a compose/reply is requested until its overlay is actually shown (or the open
  // failed). The editor opens asynchronously (create the draft, then show), and during that gap editorView
  // is still hidden, so the global keyboard-shortcut guard would let single keys (e/s/...) act on the thread
  // underneath -- which once archived and starred a thread while Compose was opening (a2795). The shortcut
  // handler also checks this flag so no key acts during the open.
  let editorOpening = false;
  // Account address -> kind (gmail/slack/messages/messenger), so changing the From account on a NEW message
  // switches the editor's mode and send path (a2795 M03). Known conversations for the To-picker.
  let accountKindByAddress = {};
  let pickerRecipients = [];
  let textedNumbers = []; // the phone numbers that have a conversation already, whatever it is listed under

  const EDITOR_TITLES = {
    reply: "Reply", reply_all: "Reply all", forward: "Forward", compose: "New message",
  };

  async function populateEditorFrom(selected) {
    editorFrom.textContent = "";
    accountKindByAddress = {};
    let accounts = [];
    try {
      const res = await getJSON("/api/accounts");
      accounts = ((res && res.accounts) || []).filter(function (a) { return a.enabled; });
    } catch (err) { console.warn("Bento: name lookup failed, using selected address", err); }
    if (!accounts.length && selected) accounts = [{ address: selected }];
    accounts.forEach(function (a) {
      const kind = a.kind || "gmail";
      accountKindByAddress[a.address] = kind;
      const opt = document.createElement("option");
      opt.value = a.address;
      const base = a.display_name ? a.display_name + " <" + a.address + ">" : a.address;
      // An account can start a compose when its plugin takes a new message (native) or picks an existing
      // conversation (requires_picker, spec 003 §4.3, S10/D3); otherwise it is offered greyed with the plugin's
      // own reason rather than as a From that would only fail on Send (a2807: unsupported is greyed, never broken).
      const descriptor = (typeof BENTO_SOURCES !== "undefined" && BENTO_SOURCES[kind]) || {};
      if (descriptor.requires_picker || bentoCapability(kind, "new_message").tier === "native") {
        opt.textContent = base;
      } else {
        opt.textContent = base + " — " + (bentoCapability(kind, "new_message").reason || "can't start a message here");
        opt.disabled = true;
      }
      if (a.address === selected) opt.selected = true;
      editorFrom.appendChild(opt);
    });
  }

  // The source the editor should present. A reply/forward keeps its thread's source; a NEW message follows the
  // chosen From account, so picking the Messenger account switches to Messenger mode (a2795 M03).
  function editorFieldSource(d) {
    return d && d.kind === "compose" ? (accountKindByAddress[editorFrom.value] || "gmail") : (d && d.source) || "gmail";
  }

  // Load the To-picker's known conversations for a picker compose, from the one generic endpoint for any chat
  // source (GET /api/recipients?source=&account=, spec 003 §3.4/§4.3, S10/D3). The old names are dropped first
  // and an answer that comes back after another From was picked is ignored, so a name never resolves to the
  // other source's conversation. Fills the datalist the picker reads.
  let recipientsSource = "";
  async function loadRecipients(source, account) {
    recipientsSource = source;
    pickerRecipients = [];
    textedNumbers = [];
    let found = [];
    let numbers = [];
    try {
      const q = "?source=" + encodeURIComponent(source) + (account ? "&account=" + encodeURIComponent(account) : "");
      const res = await getJSON("/api/recipients" + q);
      found = (res && res.recipients) || [];
      numbers = (res && res.numbers) || [];
    } catch (err) {
      console.warn("Bento: couldn't load chat recipients", err);
      showToast("Couldn't load who you can message. Reopen the message to try again.", "danger");
    }
    if (recipientsSource !== source) return;
    pickerRecipients = found;
    textedNumbers = numbers;
    const list = document.getElementById("editor-to-list");
    if (!list) return;
    list.textContent = "";
    pickerRecipients.forEach(function (r) {
      const opt = document.createElement("option");
      opt.value = r.name;
      // The browser offers a conversation for its label too: "me" finds "Scott McCarty (you)" (a3023).
      const others = (r.aliases || []).filter(function (alias) { return r.name.indexOf(alias) === -1; });
      if (others.length) opt.label = [r.name].concat(others).join(", ");
      list.appendChild(opt);
    });
  }

  // --- Someone new, from the service's own people search (a2869) ---------------
  // Only for a source that declares picker_people_search: many people share a name there, so Scott looks a name up,
  // sees who carries it, and points at one. That person's own id is what the message is then addressed to. Another name
  // after a comma is looked up the same way, and makes it a group (a2937).
  let pickedPeople = []; // each {name, thread_id}
  let nameAsked = ""; // the name in To the people listed were found for
  let peopleAsked = 0; // which search the list is waiting for: a later one, or a closed editor, drops the earlier

  const PEOPLE_POLL_MS = 1000;
  const PEOPLE_WAIT_MS = 100 * 1000; // the extension may first have to wait for its tab

  function resetPeople(d, descriptor) {
    const peopleCompose = !!descriptor.picker_people_search && d.kind === "compose";
    const start = d.source + ":new:";
    const isNew = peopleCompose && String(d.thread_id || "").indexOf(start) === 0;
    // A draft opened again keeps its picks: its names and ids are in the same order. When a comma inside a name leaves it
    // unclear which is whose, nobody counts as picked.
    const ids = isNew && d.to ? d.thread_id.slice(start.length).split(",") : [];
    const names = ids.length === 1 ? [d.to.trim()] : bentoPeopleIn(d.to, []).map(function (part) { return part.name; });
    pickedPeople = names.length === ids.length ? names.map(function (name, i) { return { name: name, thread_id: start + ids[i] }; }) : [];
    peopleAsked += 1;
    const box = document.getElementById("editor-people");
    if (!box) return;
    box.hidden = !peopleCompose;
    if (!peopleCompose) return;
    document.getElementById("editor-people-list").textContent = "";
    document.getElementById("editor-people-note").textContent = "";
    const find = document.getElementById("editor-people-find");
    find.disabled = false;
    find.querySelector(".pf-v6-c-button__text").textContent = "Find on " + (descriptor.label || "");
  }

  async function findPeople() {
    if (!currentDraft) return;
    const named = bentoPeopleIn(editorTo.value, pickedPeople);
    const name = (named.find(function (part) { return !part.person; }) || named[0] || { name: "" }).name;
    nameAsked = name;
    const note = document.getElementById("editor-people-note");
    const list = document.getElementById("editor-people-list");
    const find = document.getElementById("editor-people-find");
    if (!name) { note.textContent = "Type a name first."; return; }
    const asked = ++peopleAsked;
    const account = editorFrom.value;
    list.textContent = "";
    note.textContent = "Searching…";
    find.disabled = true;
    let found = null;
    try {
      await postJSON("/api/people", { account: account, name: name });
      const until = Date.now() + PEOPLE_WAIT_MS;
      while (asked === peopleAsked && Date.now() < until && !(found && found.done)) {
        await new Promise(function (resolve) { setTimeout(resolve, PEOPLE_POLL_MS); });
        if (asked === peopleAsked) found = await getJSON("/api/people?account=" + encodeURIComponent(account) + "&name=" + encodeURIComponent(name));
      }
    } catch (err) {
      console.warn("Bento: people search failed", err && err.name);
      found = { done: true, people: [], error: "the search didn't go through" };
    }
    if (asked !== peopleAsked) return;
    find.disabled = false;
    if (!found || !found.done) note.textContent = "No answer. Is the service open in Chrome?";
    else if (found.error) note.textContent = "Couldn't search: " + found.error + ".";
    else note.textContent = found.people.length ? "Pick who to message." : "Nobody found by that name.";
    showPeople((found && found.done && found.people) || []);
  }

  function showPeople(people) {
    const list = document.getElementById("editor-people-list");
    list.textContent = "";
    people.forEach(function (p) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "bento-editor__person";
      button.textContent = p.name;
      const headline = document.createElement("span");
      headline.className = "bento-editor__person-headline";
      headline.textContent = p.connected ? p.headline : "Not a connection, so you can't message them. " + p.headline;
      button.appendChild(headline);
      button.disabled = !p.connected;
      button.addEventListener("click", function () { pickPerson(p); });
      const item = document.createElement("li");
      item.appendChild(button);
      list.appendChild(item);
    });
  }

  // The person takes the place of the name they were found for; everyone else To names stays.
  function pickPerson(p) {
    const person = { name: p.name, thread_id: p.thread_id };
    const named = bentoPeopleIn(editorTo.value, pickedPeople).filter(function (part) {
      return !part.person || part.person.thread_id !== p.thread_id; // picked again: still once
    });
    let at = named.findIndex(function (part) { return !part.person && part.name === nameAsked; });
    if (at < 0) at = named.findIndex(function (part) { return !part.person; });
    if (at < 0) at = named.findIndex(function (part) { return part.name === nameAsked; }); // someone else of that name instead
    if (at < 0) at = named.length;
    // "Dee Dunn, MBA" typed whole reads as two names; the rest of it goes with the person.
    const more = p.name.split(",").slice(1).map(function (s) { return s.trim().toLowerCase(); });
    let taken = 1;
    while (more.length && named[at + taken] && !named[at + taken].person && named[at + taken].name.toLowerCase() === more.shift()) taken += 1;
    named.splice(at, taken, { name: p.name, person: person });
    pickedPeople = named.map(function (part) { return part.person; }).filter(Boolean);
    editorTo.value = named.map(function (part) { return part.name; }).join(", ");
    document.getElementById("editor-people-list").textContent = "";
    document.getElementById("editor-people-note").textContent = named.length > 1
      ? "Group: " + pickedPeople.map(function (q) { return q.name; }).join(", ")
      : "To " + p.name + (p.headline ? ", " + p.headline : "");
    scheduleEditorSave();
  }

  // Where To leads right now, for a source whose recipient is picked (see bentoPickerTarget). A name with no known
  // conversation may start a new one not at all, as typed, or by picking the person.
  function pickerTargetNow(descriptor) {
    const allowNew = descriptor.picker_people_search ? "pick" : !!descriptor.picker_new_from_search;
    const target = bentoPickerTarget(editorTo.value, pickerRecipients, allowNew, pickedPeople,
      descriptor.picker_new_from_number ? descriptor.id : "", textedNumbers);
    // Where the service takes one new person at a time (Slack), several are refused, picked or not. A group he already
    // has is a conversation, found by its name above (a2941).
    const startsNew = !!target.error || bentoIsNewChat(target.thread_id);
    if (allowNew === "pick" && !descriptor.picker_people_group && startsNew && bentoPeopleIn(editorTo.value, pickedPeople).length > 1) {
      return { error: "Bento can start a " + descriptor.label + " conversation with one person at a time. For a group, pick one you already have." };
    }
    return target;
  }

  // Who Send would text, {to, isNew}, where a typed number may start the conversation: the button names them (a2911).
  let sendsTo = null;

  // Keep Send disabled until a picker compose's To has resolved to exactly one conversation (or, for a source
  // whose service can start a new chat from a typed name, until a name is typed): the chosen recipient is what
  // makes the send safe (spec 003 §4.3, S10/D3). Why it is disabled is written out under To, since a phone shows no
  // tooltip (a2911). In any other mode Send stays enabled and that line is hidden.
  function updatePickerSendState() {
    const why = document.getElementById("editor-to-why");
    sendsTo = null;
    if (why) why.hidden = true;
    if (!currentDraft) return;
    const source = editorFieldSource(currentDraft);
    const descriptor = (typeof BENTO_SOURCES !== "undefined" && BENTO_SOURCES[source]) || {};
    if (!(descriptor.requires_picker && currentDraft.kind === "compose")) return;
    const resolved = pickerTargetNow(descriptor);
    editorSend.disabled = !!resolved.error;
    editorSend.title = resolved.error || "";
    if (why) {
      why.textContent = resolved.error || "";
      why.hidden = !resolved.error;
    }
    if (descriptor.picker_new_from_number && !resolved.error) sendsTo = { to: editorTo.value.trim(), isNew: !!resolved.isNew };
    setEditorSendLabel(currentDraft);
  }

  // The Send button label for a draft: a maybe_sent one warns a resend could arrive twice, and pressing it is
  // the confirm. Re-set on open and after each autosave, since editing keeps maybe_sent set (a2828).
  function setEditorSendLabel(d) {
    const span = editorSend.querySelector(".pf-v6-c-button__text");
    if (span) span.textContent = bentoSendLabel(sendsTo, !!(d && d.maybe_sent));
  }

  // Re-fetch the open draft and repaint, so one that turned maybe_sent mid-edit shows its warning and new label
  // without losing the editor (a2828).
  async function reloadOpenDraft() {
    const fresh = await getJSON("/api/drafts/" + currentDraft.id);
    if (currentDraft && currentDraft.id === fresh.id) { currentDraft = fresh; paintEditorMode(fresh); }
  }

  function fillEditorFields(d) {
    editorTo.value = d.to || "";
    editorCc.value = d.cc || "";
    editorSubject.value = d.subject || "";
    editorBody.value = d.body || "";
    paintEditorMode(d);
  }

  // Everything about the editor that follows from the draft's kind and account. An editor that is already open is
  // repainted with this alone: what is in the fields by then is newer than any draft just read (a2922).
  function paintEditorMode(d) {
    document.getElementById("editor-title").textContent = EDITOR_TITLES[d.kind] || "New message";
    // Chat sources have no email recipient/subject fields. A NEW message whose source picks its recipient
    // (requires_picker: Slack, Google Messages, Messenger, LinkedIn) keeps To visible as a picker over known
    // conversations; a chat reply hides it (its conversation is set). Cc/Subject stay hidden for any chat
    // (spec 003 §4.3, S10/D3). Descriptor-driven, never a source name.
    const source = editorFieldSource(d);
    const descriptor = (typeof BENTO_SOURCES !== "undefined" && BENTO_SOURCES[source]) || {};
    const chat = bentoIsChatSource(source);
    const chatPickerCompose = !!descriptor.requires_picker && d.kind === "compose";
    editorStatus.textContent = chatPickerCompose
      ? ("Pick a conversation you already have" + (descriptor.picker_people_search ? ", or type a name and find them on " + descriptor.label + "." + (descriptor.picker_people_group ? " For a group, add more names after a comma." : "")
        : descriptor.picker_new_from_search ? ", or type a name to start a new chat."
          : descriptor.picker_new_from_number ? ", or type a phone number." : "."))
      : chat
        ? ("Sent through your open " + (descriptor.label || "") + " tab.")
        : d.recipients_unread
          ? "Bento hasn't read who else got this message; check To and Cc."
          : "";
    // A draft that may already have gone out warns here and on its Send button, never silently resends (a2828).
    if (d.maybe_sent) editorStatus.textContent = "This may already have been sent — check before sending it again.";
    editorTo.closest(".bento-editor__row").hidden = chat && !chatPickerCompose;
    editorCc.closest(".bento-editor__row").hidden = chat;
    editorSubject.closest(".bento-editor__row").hidden = chat;
    // A picker compose: To is a picker over known conversations (datalist); other modes are free text.
    if (chatPickerCompose) {
      editorTo.setAttribute("list", "editor-to-list");
      editorTo.placeholder = descriptor.picker_new_from_search ? "Who to message"
        : descriptor.picker_new_from_number ? "Pick a conversation or type a phone number" : "Pick a conversation";
    } else {
      editorTo.removeAttribute("list");
      editorTo.placeholder = "";
    }
    // The editor only opens for a source that can send, so Send starts enabled; a picker compose then holds Send
    // disabled until the To resolves to one conversation (updatePickerSendState, spec 003 §4.3, S10/D3).
    editorSend.disabled = false;
    editorSend.title = "";
    resetPeople(d, descriptor);
    updatePickerSendState();
    setEditorSendLabel(d);
    paintForwarded(d);
    paintReplyingTo(d);
  }

  // Where he types first: who it goes to while that is open and empty, else the message itself (a2914). Until then the
  // keyboard was on the editor's frame, and the words of a reply went nowhere.
  function firstEditorField(d) {
    const asksWho = d.kind !== "reply" && d.kind !== "reply_all" && !editorTo.closest(".bento-editor__row").hidden;
    return asksWho && !editorTo.value.trim() ? editorTo : editorBody;
  }

  // Where a Slack reply goes: the message it answers, in that message's thread, or else the conversation (a2910).
  function paintReplyingTo(d) {
    const box = document.getElementById("editor-replying");
    if (!box) return;
    const about = d.replying_to;
    box.hidden = !about;
    box.textContent = "";
    if (!about) return;
    const where = about.conversation || "this conversation";
    const inThread = /^\d+\.\d+$/.test(d.slack_channel || "");
    box.appendChild(el("p", "bento-editor__replying-to", d.reply_to_message_id
      ? "Replying in a thread to " + (about.from || "a message") + (about.from === where ? "" : " in " + where)
      : (inThread ? "Replying in this thread in " : "New message in ") + where));
    if (about.text) box.appendChild(el("p", "bento-editor__replying-text", slackUnescape(about.text)));
  }

  // The message a mail Forward carries. Gmail puts it under his words as it sends, so it is shown here to read, never
  // as text in the box, which would send it twice (a2914). A chat's Forward has its text in the box already.
  function paintForwarded(d) {
    const box = document.getElementById("editor-forwarded");
    if (!box) return;
    const original = d.kind === "forward" ? d.forwarded : null;
    box.hidden = !original;
    box.textContent = "";
    if (!original) return;
    box.appendChild(el("p", "bento-editor__forwarded-note", "Gmail adds this message below yours when it sends:"));
    [["From", original.from], ["Date", original.date], ["Subject", original.subject], ["To", original.to],
      ["Attached", original.attachments]].forEach(function (line) {
      if (line[1]) box.appendChild(el("p", "bento-editor__forwarded-line", line[0] + ": " + line[1]));
    });
    box.appendChild(el("div", "bento-editor__forwarded-body",
      original.body || "Bento doesn't have this message's text yet. Gmail still includes it."));
  }

  // Open the editor on a draft that ``getDraft`` resolves (created fresh, or re-fetched), holding the
  // editorOpening guard across the async gap so no stray key acts on the thread underneath while it opens.
  async function openEditorWith(getDraft, errorMessage) {
    editorOpening = true;
    try {
      // Another draft takes the editor over: what is in it is saved first, or stays.
      if (!(await saveEditorWords())) return;
      const d = await getDraft();
      currentDraft = d;
      await populateEditorFrom(d.account);
      const fs = editorFieldSource(d);
      if (((typeof BENTO_SOURCES !== "undefined" && BENTO_SOURCES[fs]) || {}).requires_picker) await loadRecipients(fs, d.account);
      fillEditorFields(d);
      openOverlay(editorView, editorPanel);
      firstEditorField(d).focus();
    } catch (err) {
      showError(err && err.reason ? errorMessage.replace(/\.$/, ": ") + err.reason + "." : errorMessage);
    } finally {
      editorOpening = false;
    }
  }

  // ``messageId``: the message a chat's Forward or Slack's Reply is on. A Forward opens as a new message with its text
  // in it, a Reply goes in that message's thread.
  function openEditor(kind, threadId, messageId) {
    return openEditorWith(
      async function () {
        await bodiesHere(threadId);
        return postJSON("/api/drafts", { kind: kind, thread_id: threadId || "", message_id: messageId || "" });
      },
      "Couldn't open the editor."
    );
  }

  // Reopen an existing draft where he wrote it (used by the Drafts list and the send-failure Retry).
  async function openDraftById(draftId) {
    try {
      const d = await getJSON("/api/drafts/" + encodeURIComponent(draftId));
      if (takeBackUnsent(d)) { openThread(d.thread_id); return; } // typed in the chat's own box: it's back there
      // A text in a conversation has Retry and Edit in its box; one to a new number has no conversation yet (a2911).
      if (d.source === "messages" && d.thread_id && !bentoIsNewChat(d.thread_id)) { openThread(d.thread_id); return; }
      await openEditorWith(function () { return d; }, "Couldn't reopen that draft.");
    } catch (err) {
      showError("Couldn't reopen that draft.");
    }
  }

  // Changing the From account on a NEW message re-derives the mode (and source) from the chosen account, so
  // picking the Messenger account turns the form into a Messenger compose with a contact picker (a2795 M03).
  async function onEditorFromChange() {
    if (currentDraft && currentDraft.kind === "compose") {
      currentDraft.source = accountKindByAddress[editorFrom.value] || "gmail";
      if (((typeof BENTO_SOURCES !== "undefined" && BENTO_SOURCES[currentDraft.source]) || {}).requires_picker) {
        await loadRecipients(currentDraft.source, editorFrom.value);
        if (!currentDraft) return; // closed while the names loaded
      }
      paintEditorMode(currentDraft);
    }
    scheduleEditorSave();
  }

  function scheduleEditorSave() {
    if (!currentDraft) return;
    updatePickerSendState(); // a picker compose's Send tracks the To as it is typed/picked
    editorStatus.textContent = "Saving…";
    if (editorSaveTimer) clearTimeout(editorSaveTimer);
    editorSaveTimer = setTimeout(saveEditor, 700);
  }

  async function saveEditor() {
    if (!currentDraft) return null;
    if (editorSaveTimer) { clearTimeout(editorSaveTimer); editorSaveTimer = null; }
    try {
      const d = await postJSON2("PATCH", "/api/drafts/" + currentDraft.id, {
        account: editorFrom.value,
        // A NEW message's source follows the chosen From account, so a Messenger compose is stored (and sent)
        // as Messenger rather than defaulting to gmail (a2795 M03).
        source: editorFieldSource(currentDraft),
        to: editorTo.value,
        cc: editorCc.value,
        subject: editorSubject.value,
        body: editorBody.value,
      });
      if (!currentDraft || currentDraft.id !== d.id) return d; // the editor closed while this was saving
      currentDraft = d;
      setEditorSendLabel(d); // an edit keeps maybe_sent, so the "Send again" warning must survive the save
      editorStatus.textContent = "Saved";
      return d;
    } catch (err) {
      // A 409 means it is already on its way (queued/being sent/sent): too late to save, not a cause for alarm,
      // and never once the editor has closed (a2828).
      if (/HTTP 409/.test(err && err.message)) {
        if (currentDraft) editorStatus.textContent = "Already sending — your last change wasn't saved.";
        return null;
      }
      editorStatus.textContent = "Not saved";
      if (currentDraft && !editorSaveTimer) editorSaveTimer = setTimeout(saveEditor, EDITOR_RETRY_MS);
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
    const fieldSource = editorFieldSource(currentDraft);
    const sendDescriptor = (typeof BENTO_SOURCES !== "undefined" && BENTO_SOURCES[fieldSource]) || {};
    // A typed recipient is required only where To is free text (Gmail); a picker compose is validated just
    // below, and a chat reply already carries its conversation.
    if (!editorTo.value.trim() && editorFrom.value && !bentoIsChatSource(fieldSource)) {
      showToast("Add a recipient first.", "danger");
      return;
    }
    // A picker compose: resolve the To to the conversation the send goes INTO. The names are re-read now
    // (someone may have written since the editor opened). A source whose service can start a new chat from a
    // typed name (picker_new_from_search, Messenger) may send an empty thread_id and let the extension run the
    // service's own New-message search; every other picker source must resolve to one existing conversation,
    // else the editor stays open (spec 003 §4.3, S10/D3).
    if (sendDescriptor.requires_picker && currentDraft.kind === "compose") {
      await loadRecipients(fieldSource, editorFrom.value); // the draft may not have caught up with From yet
      if (!currentDraft) return; // closed while the names loaded
      const target = pickerTargetNow(sendDescriptor);
      if (target.error) { showToast(target.error, "danger"); return; }
      try {
        await postJSON2("PATCH", "/api/drafts/" + currentDraft.id, { thread_id: target.thread_id });
      } catch (err) {
        showToast("Couldn't prepare that message.", "danger");
        return;
      }
    }
    editorSend.disabled = true;
    const confirmed = !!currentDraft.maybe_sent; // what the button said when he pressed it: the save may change it
    try {
      // Never arm/send against stale server content: if the save of the user's latest edits
      // failed, saveEditor returns null -- stop here rather than send what the server last had.
      const saved = await saveEditor();
      if (saved === null) {
        showToast("Couldn't save your changes — not sent.", "danger");
        return;
      }
      let armed;
      try {
        // A maybe_sent draft arms only behind confirm_resend; the "Send again (may arrive twice)" button is the confirm.
        armed = await postJSON("/api/drafts/" + currentDraft.id + "/arm",
          confirmed ? { confirm_resend: true } : {});
      } catch (err) {
        // 409: it turned maybe_sent while open (a send of it may have gone). Reload so the warning and new label
        // show, tell him to check first, and do NOT resend (a2828).
        if (/HTTP 409/.test(err && err.message)) {
          await reloadOpenDraft();
          showToast("This may already have been sent — check before sending it again.", "danger");
          return;
        }
        throw err;
      }
      await postJSON("/api/drafts/" + currentDraft.id + "/send", { token: armed.token });
      watchSend();
      showToast("Send queued — your browser will deliver it.", "success");
      // A chat reply sent through this overlay (Slack today; Messenger/LinkedIn reply via the inline composer,
      // Messages via its own box) shows an optimistic bubble until the real one comes back (a2805).
      if (bentoIsChatSource(saved.source) && saved.kind === "reply") showSendingReply(saved);
      closeEditor();
    } catch (err) {
      showToast(err.reason ? "Not sent: " + err.reason + "." : "Couldn't queue that send.", "danger");
    } finally {
      editorSend.disabled = false;
    }
  }

  // Send a chat draft as it stands on the server, from the message box or again after it failed (a2795 M19 Retry):
  // arm a fresh token and post it to the send path.
  // ``confirmResend`` carries the labelled-button confirmation for a maybe_sent draft, so the re-arm is allowed (a2828).
  async function retryChatDraft(draftId, confirmResend) {
    const armed = await postJSON("/api/drafts/" + draftId + "/arm", confirmResend ? { confirm_resend: true } : {});
    await postJSON("/api/drafts/" + draftId + "/send", { token: armed.token });
    watchSend();
  }

  // Delete a failed chat draft (a2795 M19 Dismiss): drop the stranded draft so it leaves the Drafts list too.
  function discardChatDraft(draftId) {
    return deleteDraft(draftId);
  }

  async function discardEditor() {
    if (currentDraft) {
      const gone = currentDraft.id;
      if (editorSaveTimer) { clearTimeout(editorSaveTimer); editorSaveTimer = null; }
      currentDraft = null;
      try {
        await deleteDraft(gone);
      } catch (e) {
        // The draft is still on the server, so it will reappear in the list -- tell the reader rather than
        // let it silently come back (a3073).
        console.warn("Bento: draft delete failed", e);
        showToast("Couldn't discard that draft — it may come back.", "danger");
      }
    }
    closeEditor();
  }

  // Save what was typed since the last autosave. False, with the editor left as it is, when it couldn't be (a2915).
  async function saveEditorWords() {
    while (currentDraft && editorSaveTimer) {
      if ((await saveEditor()) === null && editorSaveTimer) {
        showToast("Couldn't save what you typed, so it stays open here.", "danger");
        return false;
      }
    }
    return true;
  }

  // Close the editor. Words typed since the last autosave are saved first, and then the server is told, so
  // a Gmail reply's draft goes to Gmail's Drafts too.
  async function closeEditor() {
    const closing = currentDraft;
    peopleAsked += 1; // nobody is waiting for a people search any more
    if (closing && editorSaveTimer) {
      if (!(await saveEditorWords())) return;
      if (!currentDraft || currentDraft.id !== closing.id) return; // closed, or another opened, meanwhile
    }
    currentDraft = null;
    closeOverlay(editorView);
    if (closing && closing.source === "gmail") {
      try { await postJSON("/api/drafts/" + closing.id + "/close", {}); } catch (e) { showToast("Saved in Bento, but not in Gmail's Drafts.", "danger"); }
    }
    loadDrafts();
  }

