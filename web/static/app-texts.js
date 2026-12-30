// Bento web app — the message box under a Google Messages conversation (a2819). Plain classic script,
// loaded in order with defer; shares one global lexical scope with the other app-*.js parts.
"use strict";

  // Google Messages takes Send only from a person, so Bento's Send puts the text in that tab's box and Scott
  // presses Send there. It gets there by the same single path as mail: a draft, a one-time token, the queue. The
  // draft on the server is the record, so a text that didn't go still says so, and why, after a reload.
  // thread id -> [{id, body, quoted, state, why, before}], oldest first. ``quoted`` is the text a reply answers.
  const textSends = {};
  const textUnsent = {}; // thread id -> what is typed in the box, kept when the thread is redrawn
  const TEXT_POLL_MS = 2000;
  const TEXT_WAITING = "Waiting for you to press Send in Google Messages"; // the server's "sending"
  let textsLoaded = false; // whether the texts left from before this page have been asked for
  let textArea = null; // the box on screen: {tid, list, input}

  /**
   * The texts still to show under a conversation: all but those that have arrived in it. A line stands for
   * at most one of them, and only if it wasn't there when Send was pressed, so a second "ok" isn't taken
   * for the first.
   *
   * @param {Array<{body: string, before: (Object[]|undefined)}>} sends  ``before``: the messages there at Send
   * @param {Array<Object>} messages  the conversation as Bento has it now
   * @returns {Array<Object>} the sends not yet among the messages
   */
  function textSendsToShow(sends, messages) {
    const flat = function (s) { return String(s || "").replace(/\s+/g, " ").trim(); };
    const mine = messages.filter(function (m) { return m.from_address === "self"; });
    return sends.filter(function (send) {
      if (!send.before) return true;
      const at = mine.findIndex(function (m) {
        return flat(m.body_text) === flat(send.body) && !send.before.some(function (old) {
          return old.message_id === m.message_id && old.body_text === m.body_text;
        });
      });
      if (at >= 0) mine.splice(at, 1);
      return at < 0;
    });
  }

  function noteDraftState(send, draft) {
    send.state = draft.state === "draft" ? "failed" : draft.state;
    send.why = draft.result || "";
  }

  function drawTextSends(tid) {
    if (!textArea || textArea.tid !== tid) return;
    textArea.list.textContent = "";
    (textSends[tid] || []).forEach(function (send) { textArea.list.appendChild(textSendBubble(tid, send)); });
  }

  // Whether a failed text may have gone after all: every such reason asks him to check Google Messages first.
  function textMayHaveGone(why) {
    return /; check (it|Google Messages) before /.test(why || "");
  }

  // What went wrong with a text. Never "Not sent" for one that may have gone.
  function textTrouble(why) {
    return (textMayHaveGone(why) ? "Not confirmed" : "Not sent") + (why ? ": " + why.replace(/; not sent$/, "") : "");
  }

  // One text on its way, or one that didn't go, with the reason and what he can do about it.
  function textSendBubble(tid, send) {
    const failed = send.state === "failed";
    const bubble = el("div", "bento-textsend" + (failed ? " bento-textsend--failed" : ""));
    bubble.appendChild(el("div", "bento-textsend__body", send.body));
    const status = failed ? textTrouble(send.why)
      : send.state === "sent" ? "Sent"
        : (send.state === "sending" ? TEXT_WAITING + " " : "Handing it to Google Messages… ") + (send.why || "");
    const line = el("div", "bento-textsend__status", status);
    line.setAttribute("role", "status");
    bubble.appendChild(line);
    if (!failed) return bubble;
    const actions = el("div", "bento-textsend__actions");
    function action(label, run) {
      const button = el("button", "pf-v6-c-button pf-m-link pf-m-inline", label);
      button.type = "button";
      button.addEventListener("click", run);
      actions.appendChild(button);
    }
    function discard() {
      textSends[tid] = textSends[tid].filter(function (s) { return s !== send; });
      drawTextSends(tid);
      if (!send.id) return;
      fetch("/api/drafts/" + send.id, { method: "DELETE" })
        .catch(function (err) { console.warn("Bento: discarding a text failed", err); });
    }
    action(textMayHaveGone(send.why) ? "Try again (may arrive twice)" : "Retry", function () { queueText(tid, send); });
    action("Edit", function () {
      discard();
      if (!textArea || textArea.tid !== tid) return;
      const typed = textArea.input.value.trim();
      textArea.input.value = textUnsent[tid] = send.body + (typed ? "\n" + typed : "");
      if (send.quoted) {
        replyTarget = send.quoted;
        renderDetailBody(); // shows what it replies to again
      }
      textArea.input.focus();
    });
    action("Dismiss", discard);
    bubble.appendChild(actions);
    return bubble;
  }

  // Queue one text and follow it to the end. Used by Send and by Retry, both his own clicks.
  async function queueText(tid, send) {
    send.before = (currentThread && currentThread.thread_id === tid && currentThread.messages) || [];
    send.state = "queued";
    send.why = "";
    drawTextSends(tid);
    const quotedId = send.quoted ? send.quoted.smid : "";
    try {
      if (!send.id) {
        // "compose", not "reply": each text is its own draft, and an unsent one must never be picked up again
        // in its place, or his old words would go out instead of these.
        const draft = await postJSON("/api/drafts", { kind: "compose", source: "messages", thread_id: tid, body: send.body,
          reply_to_message_id: quotedId });
        if (draft.body !== send.body || draft.reply_to_message_id !== quotedId) throw new Error("the draft holds something else");
        send.id = draft.id;
      }
      const armed = await postJSON("/api/drafts/" + send.id + "/arm", {});
      await postJSON("/api/drafts/" + send.id + "/send", { token: armed.token });
    } catch (err) {
      console.warn("Bento: queueing a text failed", err);
      send.state = "failed";
      send.why = "Bento couldn't queue it";
      drawTextSends(tid);
      return;
    }
    followTextSend(tid, send);
  }

  // Ask how a queued text is doing until it has failed, or is sent and the conversation is fetched again, so
  // the real line takes the place of the one marked Sent.
  function followTextSend(tid, send) {
    setTimeout(async function () {
      if (!(textSends[tid] || []).includes(send)) return; // dismissed, or already in the conversation
      try {
        if (send.state !== "sent") noteDraftState(send, await getJSON("/api/drafts/" + send.id));
        drawTextSends(tid);
        if (send.state === "failed") return;
        if (send.state === "sent") {
          const fresh = await getJSON("/api/threads/" + encodeURIComponent(tid));
          if (!currentThread || currentThread.thread_id !== tid) return;
          currentThread = fresh;
          setViewMode(viewMode); // keeps the scroll position and the open cards
          return;
        }
      } catch (err) {
        console.warn("Bento: checking on a text failed", err); // Bento may be restarting: say so, ask again
        send.why = "(can't reach Bento)";
        drawTextSends(tid);
      }
      followTextSend(tid, send);
    }, TEXT_POLL_MS);
  }

  // Texts still waiting or not sent from before this page was loaded, for every conversation, asked once.
  async function loadTextSends(openTid) {
    textsLoaded = true;
    try {
      const drafts = (await getJSON("/api/drafts")).drafts;
      drafts.reverse().forEach(function (d) {
        if (d.source !== "messages" || !d.thread_id) return;
        const send = { id: d.id, body: d.body };
        if (d.reply_to_message_id) send.quoted = { tid: d.thread_id, smid: d.reply_to_message_id };
        noteDraftState(send, d);
        (textSends[d.thread_id] = textSends[d.thread_id] || []).push(send);
        if (send.state !== "failed") followTextSend(d.thread_id, send);
      });
      drawTextSends(openTid);
    } catch (err) {
      console.warn("Bento: loading unsent texts failed", err);
      textsLoaded = false; // asked again when a conversation is next opened
    }
  }

  // The message box: Enter sends, Shift+Enter starts a new line.
  function textComposer(tid, messages) {
    const wrap = el("div", "bento-textbox");
    addReplyBar(wrap, tid);
    const list = el("div", "bento-textbox__sends");
    const row = el("div", "bento-textbox__row");
    const input = el("textarea", "bento-textbox__input");
    input.rows = 1;
    input.placeholder = "Text message";
    input.setAttribute("aria-label", "Text message");
    input.value = textUnsent[tid] || "";
    input.addEventListener("input", function () { textUnsent[tid] = input.value; });
    function submit() {
      const body = input.value.trim();
      if (!body) return;
      input.value = textUnsent[tid] = "";
      const send = { body: body, quoted: takeReplyTarget(tid) };
      (textSends[tid] = textSends[tid] || []).push(send);
      queueText(tid, send);
      if (send.quoted) {
        renderDetailBody(); // takes the "Replying to" bar away
        textArea.input.focus();
      }
    }
    input.addEventListener("keydown", function (e) {
      if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
      e.preventDefault();
      submit();
    });
    const button = el("button", "pf-v6-c-button pf-m-primary", "Send");
    button.type = "button";
    button.title = "Puts it in Google Messages, where you press Send";
    button.addEventListener("click", submit);
    row.appendChild(input);
    row.appendChild(button);
    wrap.appendChild(list);
    wrap.appendChild(row);
    textArea = { tid: tid, list: list, input: input };
    textSends[tid] = textSendsToShow(textSends[tid] || [], messages);
    drawTextSends(tid);
    if (!textsLoaded) loadTextSends(tid);
    return wrap;
  }

  // Bring the Google Messages tab already open on his computer forward, on this conversation.
  function showInGoogleMessages(tid) {
    postJSON("/api/messages/open", { thread_id: tid }).then(function (reply) {
      showToast(reply.opening ? "Opening it in your Google Messages tab."
        : "Can't reach Google Messages: Chrome isn't running Bento's extension.", reply.opening ? "success" : "danger");
    }, function (err) {
      console.warn("Bento: opening in Google Messages failed", err);
      showToast("Couldn't open it in Google Messages.", "danger");
    });
  }

// Test-only surface (node), same guard as app-thread.js.
if (typeof module !== "undefined" && module.exports) {
  module.exports = { textSendsToShow, textComposer, textTrouble };
}
