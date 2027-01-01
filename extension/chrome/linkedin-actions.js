// linkedin-actions.js — what Bento does on the LinkedIn page (https://www.linkedin.com/messaging/*).
//
// Loads after linkedin-content.js in the same ISOLATED world. Three kinds of thing happen here, and nothing else:
//   1. Something Scott just did in Bento: send or reply, react, archive, mark, mute, delete. The worker has
//      already opened the right conversation in this tab; this file proves that, drives the page's OWN controls
//      as a person would, and answers only with what the page then shows.
//      Or, for a new message, looked a name up on LinkedIn's New message form, or opened that form on the one person
//      he picked (a2869), or on everyone he picked for a group (a2937).
//   2. The history walk: while he isn't using the tab, it opens a few conversations he has already read, slowly,
//      so the page loads their messages and linkedin-content.js can file them. Never an unread one: opening it
//      would tell the sender it was read. An archived one has no row to open it by, so the worker takes the tab to
//      it, one a pass, and back.
//   3. Reading what a search found: for a phrase Scott searched in Bento, it opens the conversations LinkedIn lists,
//      again never an unread one, to reach the old messages that match.
// No request is ever made or replayed. Controls are matched by their exact words, because Delete and Report sit
// right beside Archive. Message text is typed and compared here, never logged.

// The words on LinkedIn's conversation menu for each thing Bento can do, and the words that show it is already so.
var BENTO_LI_MENU = {
  archive: { press: ["archive"], done: ["unarchive", "restore", "move to inbox"] },
  unarchive: { press: ["unarchive", "restore", "move to inbox"], done: ["archive"] },
  read: { press: ["mark as read"], done: ["mark as unread"] },
  unread: { press: ["mark as unread"], done: ["mark as read"] },
  mute: { press: ["mute"], done: ["unmute"] },
  unmute: { press: ["unmute"], done: ["mute"] },
  delete: { press: ["delete conversation"], done: [] }
};

// Every word any conversation menu uses: one of these present means the menu has finished drawing, none means it is
// still fading in. Lets a half-drawn menu be told apart from one that genuinely lacks the wanted item (a2888).
var BENTO_LI_MENU_WORDS = Object.keys(BENTO_LI_MENU).reduce(function (all, k) {
  return all.concat(BENTO_LI_MENU[k].press, BENTO_LI_MENU[k].done);
}, []);

function bentoLiWords(s) {
  return String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * What to do with an open conversation menu.
 *
 * @param {string} action  a key of BENTO_LI_MENU
 * @param {string[]} labels  the menu's items, as drawn
 * @returns {{index: number, done: boolean}} the item to press, or -1; ``done`` when it is already so
 */
function bentoLiMenuChoice(action, labels) {
  var want = BENTO_LI_MENU[action];
  var words = labels.map(bentoLiWords);
  var hits = words.map(function (w, i) { return want.press.indexOf(w) >= 0 ? i : -1; }).filter(function (i) { return i >= 0; });
  var done = !hits.length && words.some(function (w) { return want.done.indexOf(w) >= 0; });
  return { index: hits.length === 1 ? hits[0] : -1, done: done };
}

// Emoji compared without the "draw it in colour" mark some places add.
function bentoLiSameEmoji(a, b) {
  var bare = function (s) { return String(s || "").replace(/\uFE0F/g, "").trim(); };
  return !!bare(a) && bare(a) === bare(b);
}

/**
 * Whether a conversation's history is all in Bento: its newest line, and back to its start or past the lookback.
 *
 * @param {{at: number, back: number, whole: boolean}|undefined} mark  what is in Bento without a gap: from ``back`` to
 *   ``at``, and ``whole`` when nothing is older than ``back``
 * @param {number} ts  the time of its newest line
 * @param {number} cutoff  the oldest time Bento keeps, 0 for all of it
 */
function bentoLiCollected(mark, ts, cutoff) {
  return !!mark && mark.at >= ts && (mark.whole || mark.back <= cutoff);
}

/**
 * The mark once everything drawn is in Bento as well. Unchanged while there is still a gap between the two.
 *
 * @param {{at: number, back: number, whole: boolean}|undefined} mark  the mark so far
 * @param {number} at  the time of the conversation's newest line
 * @param {number} oldest  the time of the oldest message drawn
 * @param {boolean} ended  whether LinkedIn has nothing older to give
 */
function bentoLiCollect(mark, at, oldest, ended) {
  if (!mark) return { at: at, back: oldest, whole: ended };
  if (oldest > mark.at) return mark;
  // A page that stops short of what it gave before isn't at the start: it only didn't load.
  return { at: at, back: Math.min(mark.back, oldest), whole: mark.whole || (ended && oldest <= mark.back) };
}

var WALK_MOST = 3; // conversations a pass; the next pass is minutes away

/**
 * The conversations the history walk should open now, inbox ones first, those never opened before those half done,
 * then newest: already read, not an ad, not collected, and with a row in the list to open it by. A row is known only
 * by its name, so it is taken to be the first conversation of that name, and another of the name never gets it: that
 * could open an unread one.
 *
 * @param {Object[]} convs  conversation records, newest first
 * @param {Object[]} rows  the list's rows as drawn
 * @param {Object<string, Object>} marks  conversation id -> its mark (see bentoLiCollect)
 * @param {Object<string, number>} misses  conversation id -> how often it wouldn't open, or showed a message
 *     Bento didn't know
 * @param {number} cutoff  the oldest time Bento keeps, 0 for all of it
 * @returns {Object[]} up to three of ``convs``, unchanged, in the order to open them
 */
function bentoLiWalkPlan(convs, rows, marks, misses, cutoff) {
  var TRIES = 3; // passes one that won't open is tried on, until the page reloads
  var rowOf = Object.create(null);
  rows.forEach(function (r) {
    var key = bentoLiLetters(r.name);
    rowOf[key] = rowOf[key] === undefined ? r : null; // two of a name: neither can be told apart
  });
  var taken = Object.create(null);
  return convs.slice().sort(function (a, b) {
    return bentoLiInInbox(b) - bentoLiInInbox(a) || !!marks[a.id] - !!marks[b.id];
  }).filter(function (c) {
    var key = bentoLiLetters(c.name);
    var row = taken[key] ? null : rowOf[key];
    taken[key] = true;
    return key && row && row.link && !row.unread && !c.unread
      && !bentoLiCollected(marks[c.id], c.ts, cutoff) && !(misses[c.id] >= TRIES);
  }).slice(0, WALK_MOST);
}

/**
 * The archived conversation to collect next, or null: already read, not an ad or spam, and not collected; one never
 * opened before one half done, then the newest. The list doesn't draw these, so they are opened by id.
 *
 * @param {Object[]} convs  conversation records, newest first
 * @param {Object<string, Object>} marks  conversation id -> its mark (see bentoLiCollect)
 * @param {Object<string, {n: number, at: number}>} tries  conversation id -> how often it failed, and when it last did
 * @param {number} cutoff  the oldest time Bento keeps, 0 for all of it
 * @param {number} now  epoch seconds
 */
function bentoLiArchivedNext(convs, marks, tries, cutoff, now) {
  return convs.filter(function (c) {
    var categories = c.categories || [];
    return categories.indexOf("ARCHIVE") >= 0 && categories.indexOf("SPAM") < 0 && bentoLiChip(c) !== "Sponsored"
      && !c.unread && !bentoLiCollected(marks[c.id], c.ts, cutoff) && bentoLiFailures(tries[c.id], now) < 3;
  }).sort(function (a, b) { return !!marks[a.id] - !!marks[b.id]; })[0] || null;
}

// How often a conversation failed to be collected. A day later it starts over: LinkedIn may only have been down.
function bentoLiFailures(tried, now) {
  return tried && now - tried.at < 24 * 60 * 60 ? tried.n : 0;
}

(function () {
  "use strict";
  if (typeof window === "undefined") return;
  if (!window.Bento || !window.BentoLinkedin || window.__bentoLinkedinActions === window.Bento) return;
  window.__bentoLinkedinActions = window.Bento; // as in linkedin-content.js

  var Bento = window.Bento;
  var page = window.BentoLinkedin;
  var STEP_MS = 400;
  var MENU_SETTLE_MS = 8 * 1000; // how long to let a conversation menu finish drawing before trusting what it offers
  var MENU_STEADY_POLLS = 2; // unchanged items for this many polls running before a menu counts as finished drawing
  var SEND_CONFIRM_MS = 15 * 1000;
  var SAVE_MS = 5 * 1000; // the page shows a change before it has saved it, and leaving sooner can undo it
  var IDLE_MS = 60 * 1000; // how long after Scott's last touch the tab counts as free
  var BOX_IN_USE = "there is an unsent message in LinkedIn's own box";
  var working = ""; // what is running in this tab, "" when nothing is
  var wanted = false; // the worker has something of Scott's to do: the walk gives way
  var lastTouch = 0;

  ["pointerdown", "keydown", "wheel"].forEach(function (type) {
    // isTrusted: only Scott's own input counts, never an event this script makes.
    document.addEventListener(type, function (e) { if (e.isTrusted) lastTouch = Date.now(); }, true);
  });

  function wait(ms) {
    return Bento.bgTick(ms);
  }

  // Resolve what ``look`` finds, asking every STEP_MS, or null after ``ms``: the one poll both LinkedIn scripts
  // share, provided by linkedin-content.js on the BentoLinkedin bus (a2865), so there is a single copy of it.
  function until(ms, look) {
    return page.until(ms, look);
  }

  function drawn(el) {
    return !!el && el.offsetParent !== null;
  }

  function all(root, selector) {
    return root ? Array.prototype.slice.call(root.querySelectorAll(selector)) : [];
  }

  function label(el) {
    return Bento.attr(el, "aria-label") || Bento.text(el);
  }

  var LIST = ".msg-s-message-list";
  var SPINMAIL = ".msg-spinmail-thread-presenter"; // how LinkedIn draws an InMail / Sponsored conversation

  // Everything that belongs to the chat around a message list: out as far as it goes before taking in the list of
  // conversations or another chat.
  function chatAround(list) {
    var chat = list;
    for (var up = list.parentElement; up; up = up.parentElement) {
      var foreign = Bento.q(up, "li.msg-conversation-listitem") || all(up, LIST).some(function (other) {
        return !other.contains(list) && !list.contains(other);
      });
      if (foreign) break;
      chat = up;
    }
    return chat;
  }

  // The part of the page that shows this conversation, or null. EVERY control is looked for in here and nowhere
  // else: the rows of the list and LinkedIn's floating Messaging window have the same ones, for other people. It is
  // known by the messages drawn in it, all this conversation's, since the address changes before the page does.
  function pane(cid) {
    if (page.openConvId() !== cid) return null;
    var panes = all(document, LIST).filter(function (list) { return !page.floating(list); }).map(chatAround).filter(function (chat) {
      var drawnIn = page.bubbles(chat).map(function (b) { return page.conversationOf(b.urn); }).filter(Boolean);
      return drawnIn.length > 0 && drawnIn.every(function (c) { return c === cid; });
    }).filter(function (chat, i, them) { return them.indexOf(chat) === i; });
    if (panes.length > 0) return panes.length === 1 ? panes[0] : null;
    // No message list matched. An InMail / Sponsored conversation has none, and no event urns, so it can't be known
    // by its messages: fall back to its one drawn sponsored-mail presenter, widened out to the nearest ancestor that
    // holds this conversation's own actions button -- while no conversation-list row is in reach, so the control is
    // this conversation's and never another person's from the list. openConvId() is already this cid (a2888).
    var spinmail = all(document, SPINMAIL).filter(function (el) { return drawn(el) && !page.floating(el); });
    if (spinmail.length !== 1) return null;
    for (var up = spinmail[0]; up; up = up.parentElement) {
      if (Bento.q(up, "li.msg-conversation-listitem")) return null;
      if (Bento.q(up, "button.msg-thread-actions__control")) return up;
    }
    return null;
  }

  function showing(cid) {
    return !!pane(cid);
  }

  // The messages drawn in this conversation, none when it isn't shown: never those of another chat on the page.
  function bubblesOf(cid) {
    var chat = pane(cid);
    return chat ? page.bubbles(chat) : [];
  }

  // The one such control drawn in this conversation's pane, or null: two would mean one is somebody else's.
  function only(cid, selector) {
    var found = all(pane(cid), selector).filter(function (el) { return drawn(el) && !page.floating(el); });
    return found.length === 1 ? found[0] : null;
  }

  var BOX = "form.msg-form .msg-form__contenteditable[contenteditable='true']";
  function composer(cid) {
    return only(cid, BOX);
  }

  // ---- The New message form ----------------------------------------------------------------------------------
  function drawnIn(root, selector) {
    return all(root, selector).filter(function (el) { return drawn(el) && !page.floating(el); });
  }

  // LinkedIn's New message form, or null. (Its floating window has one too, never this.)
  function newForm() {
    var forms = drawnIn(document, ".msg-compose-container");
    return forms.length === 1 ? forms[0] : null;
  }

  // The New message form when it is addressed to these people and nobody else, or null: their ids in the page's address,
  // which is how the worker opened it (linkedinFormFor), and as many recipients drawn, in any order, under the names
  // Scott picked ("Dee Dunn, Bob Baker"). Without the drawn ones the form can still show some other conversation, and
  // what is typed there would go to that.
  function addressedTo(people, names) {
    var form = newForm();
    var asked = new URLSearchParams(location.search);
    var opened = people.length === 1 ? asked.get("recipient") === people[0]
      : asked.get("recipients") === "List(" + people.map(function (id) { return "urn:li:fsd_profile:" + id; }).join(",") + ")";
    if (!form || !names || !opened) return null;
    var drawnNames = all(form, ".msg-connections-typeahead__added-recipients button.artdeco-pill--dismiss").map(function (b) {
      return (/^remove(.+)$/.exec(bentoLiLetters(label(b)).replace(/,/g, "")) || [])[1] || "";
    }).sort(function (a, b) { return b.length - a.length; });
    // A name may hold commas itself, so each drawn one is taken out of the list, longest first, until nothing is left.
    var left = bentoLiLetters(names).replace(/,/g, "");
    var listed = drawnNames.every(function (name) {
      var at = left.indexOf(name);
      if (!name || at < 0) return false;
      left = left.slice(0, at) + "," + left.slice(at + name.length); // what is either side never reads as one name
      return true;
    });
    return listed && drawnNames.length === people.length && !left.replace(/,/g, "") ? form : null;
  }

  // Where a message goes: how to tell it is still that place, its box, the messages drawn there, and the proof that
  // one was sent. In a conversation, or to whom Scott picked, who may have none yet.
  function conversation(cid) {
    return {
      shown: function () { return showing(cid); },
      box: function () { return composer(cid); },
      drawn: function () { return bubblesOf(cid); },
      // LinkedIn's own answer that it created this message here, or his bubble with it.
      sent: function (letters, before, known) {
        return page.created.some(function (m) { return m.n > before && m.letters === letters && m.cid === cid; })
          || ownBubble(cid, letters, known);
      }
    };
  }

  function newMessage(people, names) {
    return {
      shown: function () { return !!addressedTo(people, names); },
      box: function () {
        var boxes = drawnIn(addressedTo(people, names), BOX);
        return boxes.length === 1 ? boxes[0] : null;
      },
      drawn: function () { return page.bubbles(addressedTo(people, names) || newForm()); },
      // Its conversation has no id until LinkedIn answers, or moves on to it.
      sent: function (letters, before, known) {
        return page.created.some(function (m) { return m.n > before && m.letters === letters; })
          || (!!page.openConvId() && ownBubble(page.openConvId(), letters, known));
      }
    };
  }

  // Look a name up in LinkedIn's own people search, for Scott to pick from in Bento. Types the name, reads the answer
  // the page gets, and clears it again: nobody is picked here. Never Enter, which would take the first one offered.
  function findPeople(name) {
    function field() {
      var fields = drawnIn(newForm(), "input.msg-connections-typeahead__search-field");
      return fields.length === 1 ? fields[0] : null;
    }
    function type(into, words) {
      into.focus();
      into.value = words;
      into.dispatchEvent(new Event("input", { bubbles: true }));
    }
    var before = (page.peopleFound() || { n: 0 }).n;
    return until(12 * 1000, field).then(function (into) {
      if (!into) return fail("LinkedIn's New message form didn't open");
      type(into, name);
      return until(10 * 1000, function () {
        var found = page.peopleFound();
        return found && found.n > before && (!found.keyword || bentoLiLetters(found.keyword) === bentoLiLetters(name)) && found;
      }).then(function (found) {
        if (field()) type(field(), "");
        return found ? { ok: true, retry: false, error: "", people: found.people } : fail("LinkedIn didn't answer the search");
      });
    });
  }

  // LinkedIn opened something else instead, and doesn't list this conversation: it is no longer there.
  function gone(cid) {
    return !!page.openConvId() && page.openConvId() !== cid && page.conversations().length > 0 && !page.knows(cid);
  }

  function archived(cid) {
    return page.conversations().some(function (c) { return c.id === cid && (c.categories || []).indexOf("ARCHIVE") >= 0; });
  }

  // Resolves whether what ``check`` finds is still so once the page has had time to save it.
  function saved(check) {
    return wait(SAVE_MS).then(check);
  }

  // Why the tab can't be taken over now, "" when it can. A tab left in front counts as free once he has been away
  // from it a while: he may be sending from his phone.
  function busyWith() {
    if (working) return "another change is still running in the LinkedIn tab";
    if (page.searching()) return "a search is still running in the LinkedIn tab";
    if (document.hasFocus() && Date.now() - lastTouch < IDLE_MS) return "waiting until you're not using the LinkedIn tab";
    if (page.composers().some(Bento.text)) return BOX_IN_USE;
    return "";
  }

  // Whether the tab is doing something that stops when asked to: the history walk, or reading what a search found.
  function yields() {
    return working === "walk" || page.searching();
  }

  // For a search: whether no job has the tab. A history walk is asked to stop.
  page.yieldTab = function () {
    if (working === "walk") wanted = true;
    return !working;
  };

  function fail(error) {
    return { ok: false, retry: false, error: error };
  }

  function later(error) {
    return { ok: false, retry: true, error: error };
  }

  var DONE = { ok: true, retry: false, error: "" };
  // A delete that LinkedIn won't do on this kind (a Sponsored/InMail ad has no "Delete conversation"), done as an
  // archive instead: it leaves the inbox just the same, which is what was asked, and the note says what happened.
  var DELETED_BY_ARCHIVE = { ok: true, retry: false, error: "LinkedIn won't delete this conversation, so Bento archived it instead" };
  // Send was pressed and nothing proves what came of it: never tried again by itself.
  var MAYBE_SENT = { ok: false, retry: false, maybe_sent: true, error: "couldn't confirm it was sent; check LinkedIn before trying again" };

  // ---- Typing and sending ----------------------------------------------------------------------------------
  // Typing goes wherever the cursor is, so nothing is typed unless it is in this box. Returns the box's text after it.
  // Each line is a paragraph of its own, as Enter makes it: "insertLineBreak" can leave a bare newline character in the
  // text, and breaks made that way were missing from the message LinkedIn sent (a2933).
  function typeInto(box, words) {
    box.focus();
    if (document.activeElement !== box) return Bento.text(box);
    window.getSelection().selectAllChildren(box);
    window.getSelection().collapseToEnd();
    Bento.linesOf(words).forEach(function (line, i) {
      if (i) document.execCommand("insertParagraph", false, null);
      if (line) document.execCommand("insertText", false, line);
    });
    return Bento.text(box);
  }

  // Take back what Bento typed, if the box still holds that and nothing else. Returns whether the
  // box is rid of it: words Scott has added there are his, and stay.
  function takeBack(box, typed) {
    if (typed && Bento.text(box) === typed) {
      box.focus();
      if (document.activeElement === box) {
        window.getSelection().selectAllChildren(box);
        document.execCommand("delete", false, null);
      }
    }
    return !Bento.text(box);
  }

  // Send what is in the box, whichever way this account is set to. With LinkedIn's "Press Enter to Send" on there
  // is no Send button. The form is asked itself only if the page took no notice of Enter at all: once it has taken it,
  // the words may stay in the box until a slow answer comes, and asking again would post them twice.
  function pressSend(box, letters) {
    var form = box.closest("form");
    var buttons = all(form, "button.msg-form__send-button, button.msg-form__send-btn").filter(drawn);
    if (buttons.length) {
      if (buttons.length !== 1 || buttons[0].disabled) return Promise.resolve(false);
      buttons[0].click();
      return Promise.resolve(true);
    }
    var before = page.createdCount();
    var enter = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
    var taken = !box.dispatchEvent(new KeyboardEvent("keydown", enter)); // false when the page took it
    if (!taken) taken = !box.dispatchEvent(new KeyboardEvent("keypress", enter));
    if (!box.dispatchEvent(new KeyboardEvent("keyup", enter))) taken = true;
    if (taken) return Promise.resolve(true);
    return wait(3 * STEP_MS).then(function () {
      if (box.isConnected && bentoLiLetters(Bento.text(box)) === letters && page.createdCount() === before) form.requestSubmit();
      return true;
    });
  }

  // The bubble for one of Bento's message ids, loading older ones a few times if it isn't drawn.
  function findBubble(cid, smid) {
    var tries = 0;
    return (function look() {
      var record = page.messagesIn(cid).filter(function (m) { return m.smid === smid; })[0];
      var bubble = record && bubblesOf(cid).filter(function (b) { return b.urn === record.urn; })[0];
      if (bubble) return Promise.resolve(Object.assign(bubble, { body: record.body, cid: cid }));
      if (tries++ >= 4) return Promise.resolve(null);
      return loadOlder(cid).then(look);
    })();
  }

  // The bubble as it is drawn now: the page may have redrawn it since.
  function fresh(bubble) {
    return bubblesOf(bubble.cid).filter(function (b) { return b.urn === bubble.urn; })[0] || bubble;
  }

  // LinkedIn draws a bubble's buttons when the pointer is over it.
  function hover(bubble) {
    ["pointerover", "pointerenter", "mouseover", "mouseenter", "mousemove"].forEach(function (type) {
      bubble.item.dispatchEvent(new MouseEvent(type, { bubbles: !/enter$/.test(type) }));
    });
    return wait(STEP_MS);
  }

  function quote(cid, smid) {
    return findBubble(cid, smid).then(function (bubble) {
      if (!bubble) return "LinkedIn isn't showing the message you replied to; not sent";
      return hover(bubble).then(function () {
        var reply = all(fresh(bubble).el, "button.msg-s-event-listitem__hover-action-button").filter(function (b) {
          return /^reply\b/i.test(label(b));
        });
        if (reply.length !== 1) return "LinkedIn offers no reply on that message; not sent";
        reply[0].click();
        // Shown above the box: the start of the message being answered.
        var start = bentoLiLetters(bubble.body).slice(0, 20);
        return until(4 * 1000, function () {
          var box = composer(cid);
          return box && bentoLiLetters(box.closest("form").textContent).indexOf(start) >= 0;
        }).then(function (shown) { return shown ? "" : "LinkedIn didn't take the reply; not sent"; });
      });
    });
  }

  // Send one message Scott wrote in Bento, into the conversation it names or to whom he picked. (Never by looking a
  // person up by name: many people share one, and LinkedIn's search offers strangers.) A failure BEFORE Send is pressed leaves the box empty and nothing sent.
  // AFTER it, nothing is claimed without proof, and nothing is tried twice: a second try could write someone twice.
  function send(draft) {
    var cid = bentoLiCidOf(draft.thread_id);
    var words = String(draft.body || "").trim();
    var letters = bentoLiLetters(words);
    if (!cid || !letters) return Promise.resolve(fail("there is nothing to send, or no conversation to send it to; not sent"));
    var people = bentoLiPeopleOf(cid);
    var place = people.length ? newMessage(people, draft.to) : conversation(cid);
    var pressed = false;
    var ready = draft.reply_to_message_id ? quote(cid, draft.reply_to_message_id) : Promise.resolve("");
    return ready.then(function (trouble) {
      if (trouble) return fail(trouble);
      return until(8 * 1000, place.box).then(function (box) {
        if (!box) return fail("LinkedIn has no message box in this conversation; not sent");
        return tellTyping(draft.id).then(function () {
          // All in one step with the typing: still this conversation, and nobody's words in the box.
          if (!place.shown() || place.box() !== box) return later("LinkedIn moved to another conversation");
          if (Bento.text(box)) return later(BOX_IN_USE);
          var typed = typeInto(box, words);
          return wait(2 * STEP_MS).then(function () { return press(box, typed); });
        });
        function press(box, typed) {
          // Looked at again at the last moment: the right conversation, and exactly his words, on the lines he put them.
          if (!place.shown() || bentoLiLetters(Bento.text(box)) !== letters) {
            return fail(takeBack(box, typed) ? "LinkedIn didn't take the text; not sent"
              : "there were other words in LinkedIn's box, and Bento's may still be there too; not sent");
          }
          if (!Bento.keepsLines(box, Bento.linesOf(words), bentoLiLetters)) {
            return fail(takeBack(box, typed) ? "LinkedIn's box lost the message's line breaks; not sent"
              : "LinkedIn's box lost the message's line breaks, and Bento's words may still be in it; not sent");
          }
          var known = place.drawn().map(function (b) { return b.urn; });
          var before = page.createdCount();
          pressed = true;
          return pressSend(box, letters).then(function (went) {
            if (!went) {
              takeBack(box, typed);
              return fail("LinkedIn's Send button isn't ready; not sent");
            }
            return until(SEND_CONFIRM_MS, function () {
              return place.sent(letters, before, known);
            }).then(function (proof) { return proof ? DONE : MAYBE_SENT; });
          });
        }
      });
    }).catch(function (err) {
      console.warn("Bento: LinkedIn send stopped", err.name);
      return pressed ? MAYBE_SENT : fail("LinkedIn didn't respond as expected; not sent");
    });
  }

  // Told to the worker before the first word goes in. If this page then dies, the message may have gone, so it is
  // never sent again by itself. No answer means no typing.
  function tellTyping(id) {
    return new Promise(function (resolve, reject) {
      chrome.runtime.sendMessage({ type: "BENTO_LI_TYPING", id: id }, function (answer) {
        if (chrome.runtime.lastError || !answer) reject(new Error("worker unreachable"));
        else resolve();
      });
    });
  }

  // His bubble with these words and a real message id (one still on its way carries a made-up id), and not drawn before.
  function ownBubble(cid, letters, known) {
    return bubblesOf(cid).some(function (b) {
      return b.own && known.indexOf(b.urn) < 0 && /msg_message:\(.+,2-/.test(b.urn)
        && bentoLiLetters(Bento.text(Bento.q(b.item, ".msg-s-event-listitem__body"))) === letters;
    });
  }

  // ---- Reactions ---------------------------------------------------------------------------------------------
  function react(action) {
    var cid = bentoLiCidOf(action.thread_id);
    var emoji = action.emoji;
    var remove = action.remove === true;
    // His earlier reactions this one replaces (Slack and LinkedIn both let him hold several): taken off once the
    // new one is on, so a refusal there leaves the old ones on rather than losing both (a2915). None on a remove.
    var replaces = remove ? [] : (action.replaces || []);
    var bubble = null;
    // His pill for ``which`` as the page shows it now, whether or not it is his.
    function pillFor(which) {
      return fresh(bubble).reactions.filter(function (r) { return bentoLiSameEmoji(r.emoji, which); })[0];
    }
    function settled() {
      var shown = pillFor(emoji);
      return remove ? !(shown && shown.mine) : !!(shown && shown.mine);
    }
    // The replaced reactions still on as his -- those left to take off.
    function leftOn() {
      return replaces.filter(function (r) { var p = pillFor(r); return !!(p && p.mine); });
    }
    // Take the replaced reactions off, one at a time; resolves true once none of his remain, harmless on a rerun.
    function takeReplacedOff() {
      var on = leftOn();
      if (!on.length) return Promise.resolve(true);
      pillFor(on[0]).button.click();
      return until(6 * 1000, function () { return leftOn().length < on.length; }).then(function (fewer) {
        return fewer ? takeReplacedOff() : false;
      });
    }
    // Put the new reaction on (or take it off): its button, clicked, then held until the page shows and saves it.
    // ``null`` when LinkedIn offers no such reaction; true/false whether it settled.
    function putNew() {
      if (settled()) return Promise.resolve(true);
      var shown = pillFor(emoji);
      return (shown ? Promise.resolve(shown.button) : pickEmoji(bubble, emoji)).then(function (button) {
        if (!button) return null;
        button.click();
        return until(6 * 1000, settled).then(function (ok) { return ok && saved(settled); });
      });
    }
    return findBubble(cid, action.source_message_id).then(function (found) {
      bubble = found;
      if (!bubble) return fail("LinkedIn isn't showing that message");
      return putNew().then(function (ok) {
        if (ok === null) return fail("LinkedIn doesn't offer that reaction on this message");
        if (!ok) return fail("LinkedIn didn't show the reaction change");
        // The new one is on and saved; only now do the ones it replaces come off, and it is done once they are.
        return takeReplacedOff().then(function (off) {
          return off && (!replaces.length || saved(function () { return !leftOn().length; }));
        }).then(function (off) {
          return off ? DONE : fail("LinkedIn didn't take the replaced reaction off");
        });
      });
    });
  }

  // The button for an emoji: one of the few drawn with the bubble, else from LinkedIn's emoji keyboard, which may open
  // apart from it. There it must be something that wasn't on the page before, and not in any chat or list.
  function pickEmoji(bubble, emoji) {
    function offered(root) {
      var hits = all(root, "button, [role='button'], [role='gridcell'], [role='option']").filter(function (b) {
        return bentoLiSameEmoji(Bento.text(b), emoji) && !b.closest(".msg-reactions-reaction-summary-presenter__container");
      });
      // The innermost: a click on a cell around the button does nothing.
      return hits.filter(function (b) { return !hits.some(function (inner) { return inner !== b && b.contains(inner); }); });
    }
    return hover(bubble).then(function () {
      var quick = offered(fresh(bubble).el)[0];
      if (quick) return quick;
      var keyboard = Bento.q(fresh(bubble).el, "button.msg-reactions__entry-point");
      if (!keyboard || Bento.attr(keyboard, "aria-expanded") === "true") return null;
      keyboard.click();
      // Every message shares one keyboard, left filled in once used. LinkedIn points it at this message, then shows it.
      return until(5 * 1000, function () {
        var panel = document.getElementById(Bento.attr(keyboard, "aria-controls"));
        return panel && Bento.attr(panel, "aria-hidden") === "false" && offered(panel)[0];
      }).then(function (found) {
        if (!found) keyboard.click(); // shut it again
        return found;
      });
    });
  }

  // ---- The conversation's own menu ---------------------------------------------------------------------------
  function menuItems(cid) {
    var button = "button.msg-thread-actions__control";
    var open = only(cid, button);
    if (!open) return Promise.resolve([]);
    if (Bento.attr(open, "aria-expanded") !== "true") open.click();
    var items = function () { return all(pane(cid), ".msg-thread-actions__dropdown-option").filter(drawn); };
    return until(8 * 1000, function () {
      if (items().length) return true;
      // LinkedIn fills an open menu only once its fade-in's transition starts, and Chrome starts no transition in a
      // tab that isn't drawing -- a background tab, or a visible but UNFOCUSED one (a2888 live QE). Whenever the menu
      // is open but still empty, start it ourselves, on the button and on the dropdown content it fades in.
      var opened = only(cid, button + "[aria-expanded='true']");
      if (opened) {
        [opened, Bento.q(pane(cid), ".artdeco-dropdown__content")].forEach(function (el) {
          if (el) el.dispatchEvent(new TransitionEvent("transitionstart", { propertyName: "visibility", bubbles: true }));
        });
      }
      return false;
    }).then(items);
  }

  function closeMenu(cid) {
    var open = only(cid, "button.msg-thread-actions__control[aria-expanded='true']");
    if (open) open.click();
  }

  // Open the conversation menu and settle on what it offers before acting. Reading it too early is how an Archive
  // or Delete that IS on the menu got reported "not offered" (a2888 live QE): act the moment the wanted item (or its
  // done-state) shows; otherwise only conclude it is absent once the menu is drawn (holds a word we know) AND has
  // stopped changing -- the SAME items by text, not just the same count, for MENU_STEADY_POLLS polls running, so a
  // menu still drawing or swapping one item in for another is never mistaken for a finished one. It stays open
  // between tries (menuItems only clicks a closed one), so the page keeps drawing into it.
  function settleMenu(verb, cid) {
    var deadline = Date.now() + MENU_SETTLE_MS;
    var was = null; // the menu's item text, joined, on the previous look
    var steady = 0; // polls running the items have been unchanged
    function look() {
      return menuItems(cid).then(function (items) {
        var texts = items.map(Bento.text);
        var choice = bentoLiMenuChoice(verb, texts);
        var signature = texts.join("\x1f");
        steady = signature === was ? steady + 1 : 0;
        was = signature;
        var known = texts.some(function (t) { return BENTO_LI_MENU_WORDS.indexOf(bentoLiWords(t)) >= 0; });
        if (choice.index >= 0 || choice.done || (known && steady >= MENU_STEADY_POLLS) || Date.now() > deadline) {
          return { items: items, texts: texts, choice: choice };
        }
        return wait(STEP_MS).then(look);
      });
    }
    return look();
  }

  function menu(action) {
    var cid = bentoLiCidOf(action.thread_id);
    var verb = action.action;
    var before = page.changeCount();
    // Whether the page shows a mark has happened.
    function happened() {
      if (page.openConvId() !== cid) {
        return Promise.resolve(verb === "unread" && page.conversations().some(function (c) { return c.id === cid && c.unread; }));
      }
      return menuItems(cid).then(function (items) {
        closeMenu(cid);
        return bentoLiMenuChoice(verb, items.map(Bento.text)).done;
      });
    }
    return settleMenu(verb, cid).then(function (opened) {
      var items = opened.items;
      var texts = opened.texts;
      var choice = opened.choice;
      // No "Delete conversation" on this kind (a Sponsored/InMail ad): archive takes it out of the inbox just as the
      // delete asked, so fall back to it from the same open menu and say so. Neither offered -> nothing can be done,
      // so fail now (terminal) and let Bento roll back -- never hold it, which would only sit for minutes (a2888).
      if (verb === "delete" && choice.index < 0 && !choice.done) {
        var archive = bentoLiMenuChoice("archive", texts);
        if (archive.done) { closeMenu(cid); page.forget(cid); return DELETED_BY_ARCHIVE; }
        if (archive.index < 0) { closeMenu(cid); return fail("LinkedIn offers neither delete nor archive on this conversation"); }
        items[archive.index].click();
        return until(SEND_CONFIRM_MS, function () { return page.accepted("archive", cid, before); }).then(function (yes) {
          if (yes) page.forget(cid);
          return yes ? DELETED_BY_ARCHIVE : fail("LinkedIn didn't confirm archiving it instead; check LinkedIn");
        });
      }
      if (choice.done || choice.index < 0) closeMenu(cid);
      // The menu can still offer "Archive" on one that LinkedIn itself says is archived.
      if (choice.done && verb === "unarchive" && archived(cid)) return fail("LinkedIn's menu doesn't offer that on this conversation");
      if (choice.done) return DONE;
      // A kind whose menu has no such mark: opening it, which was done, is the only way to read it.
      if (verb === "read" && choice.index < 0 && showing(cid) && !isUnread(cid)) return DONE;
      if (choice.index < 0) return fail("LinkedIn's menu doesn't offer that on this conversation");
      items[choice.index].click();
      return (verb === "delete" ? confirmDelete() : Promise.resolve(true)).then(function (agreed) {
        if (!agreed) return fail("LinkedIn's delete question wasn't what Bento expected; nothing was deleted");
        // The page moves on to another conversation whether or not LinkedIn took it: only LinkedIn's own yes counts.
        if (verb === "archive" || verb === "unarchive" || verb === "delete") {
          return until(SEND_CONFIRM_MS, function () { return page.accepted(verb, cid, before); }).then(function (yes) {
            if (yes && verb === "delete") page.forget(cid);
            return yes ? DONE : fail("LinkedIn didn't confirm it; check LinkedIn");
          });
        }
        return wait(3 * STEP_MS).then(happened).then(function (yes) {
          return yes || wait(5 * STEP_MS).then(happened);
        }).then(function (yes) { return yes && saved(happened); }).then(function (yes) { return yes ? DONE : fail("LinkedIn didn't show that it was done"); });
      });
    });
  }

  // Opening a conversation marks it read, but one already open and marked unread since stays so (a2913): once an
  // opening has had time to be saved, the menu says which it is, and is pressed if it is still unread. The box proves
  // the conversation was drawn.
  function markRead(action, cid) {
    var notOpen = "waiting for the conversation to open in LinkedIn";
    return until(8 * 1000, function () { return composer(cid); }).then(function (box) {
      if (!box) return later(notOpen);
      return wait(SAVE_MS).then(function () { return showing(cid) ? menu(action) : later(notOpen); });
    });
  }

  // LinkedIn asks before it deletes. Its question must be about deleting, with one button that says just that.
  function confirmDelete() {
    var dialog = function () {
      return all(document, "[role='dialog'], [role='alertdialog']").filter(function (d) {
        // A chat window can be a dialog too, and its messages can say anything.
        return !page.floating(d) && !Bento.q(d, LIST + ", form.msg-form") && drawn(Bento.q(d, "button")) && /\bdelete\b/i.test(d.textContent);
      })[0];
    };
    return until(5 * 1000, dialog).then(function (asked) {
      var yes = all(asked, "button").filter(function (b) { return /^(yes, )?delete( conversation)?$/.test(bentoLiWords(Bento.text(b))); });
      if (yes.length === 1) {
        yes[0].click();
        return true;
      }
      var no = all(asked, "button").filter(function (b) { return /^(cancel|no|dismiss)$/.test(bentoLiWords(label(b))); })[0];
      if (no) no.click();
      return false;
    });
  }

  // ---- What the worker asks ------------------------------------------------------------------------------------
  function run(job, cid) {
    if (job.people) return findPeople(job.people);
    var people = job.draft ? bentoLiPeopleOf(cid) : [];
    if (people.length) {
      if (addressedTo(people, job.draft.to)) return send(job.draft);
      return fail(premiumOnly() ? "LinkedIn only lets you write to your connections without Premium; not sent"
        : "LinkedIn didn't bring up the " + (people.length > 1 ? "people" : "person") + " you picked; not sent");
    }
    if (!showing(cid)) {
      // It never came up, so nothing was done, and not finding it doesn't prove it was archived or deleted before.
      // If it may only be slow, an action is tried again.
      if (job.draft) return fail("the conversation didn't open in LinkedIn; not sent");
      if (!gone(cid)) return later("waiting for the conversation to open in LinkedIn");
      return fail("that conversation is no longer in LinkedIn");
    }
    if (job.draft) return send(job.draft);
    if (job.action.action === "react") return react(job.action);
    if (job.action.action === "read") return markRead(job.action, cid);
    if (BENTO_LI_MENU[job.action.action]) return menu(job.action);
    return Promise.resolve(fail("LinkedIn has no such control"));
  }

  // What LinkedIn shows instead of a box for someone Scott isn't connected to.
  function premiumOnly() {
    return drawnIn(newForm(), ".msg-premium-upsell-presenter").length > 0;
  }

  // BENTO_LI_LOOK: which conversation is open, and whether the tab is free; ``wanted`` asks a history walk or a search,
  // either of which is ``walking``, to stop.
  // ``touched`` is whether he has used the tab since it loaded, ``unread`` whether the conversation ``about`` is.
  // BENTO_LI_RUN: do one job in it, {draft}, {action} or {people: a name to look up}. Answers {ok, retry, error}, with
  // the ``people`` found, and ``touched`` when he used the tab meanwhile.
  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || !Bento.alive()) return undefined;
    if (message.type === "BENTO_LI_LOOK") {
      if (message.wanted) wanted = yields();
      // Signed in (S8): an authwall / login / checkpoint path means signed-out; the messaging page the content
      // script runs on otherwise means signed-in.
      var liPath = location.pathname || "";
      var liLoggedOut = /\/(authwall|login|checkpoint)(\/|$)/.test(liPath) || liPath.indexOf("/uas/login") === 0;
      // ``shown``: the tab doesn't just hold the conversation's address, it can actually drive it -- its messages
      // have been observed, so pane()/showing() recognise it. A conversation begun AFTER the tab loaded can sit at
      // its own address with nothing of it ever fetched (the page drew it before Bento observed any of it, and the
      // worker never reloaded a tab already at that address): the URL names it, but the tab can't show it, so a
      // reaction on it was held forever. The worker reloads when the tab is at the conversation but shown is false,
      // which makes the page refetch it (a3040).
      var open = page.openConvId();
      sendResponse({ open: open, busy: busyWith(), walking: yields(), front: document.hasFocus(),
        touched: lastTouch > 0, unread: !!message.about && isUnread(message.about),
        shown: !!open && showing(open), signedIn: !liLoggedOut });
      return undefined;
    }
    if (message.type !== "BENTO_LI_RUN") return undefined;
    var job = message.job;
    var cid = bentoLiCidOf((job.draft || job.action || {}).thread_id);
    var trouble = busyWith();
    if (trouble) {
      sendResponse({ ok: false, retry: true, error: trouble });
      return undefined;
    }
    working = "job";
    var startedAt = Date.now();
    var people = job.draft ? bentoLiPeopleOf(cid) : [];
    until(12 * 1000, function () { // for the page to come to where the job is done
      if (job.people) return !!newForm();
      return people.length ? !!addressedTo(people, job.draft.to) || premiumOnly() : showing(cid);
    })
      .then(function () { return run(job, cid); })
      .catch(function (err) {
        console.warn("Bento: LinkedIn action stopped", err.name);
        return fail("LinkedIn didn't respond as expected");
      })
      .then(function (answer) {
        working = "";
        Bento.syncNow({}); // file what it changed
        // He came to the tab meanwhile: it is his, and the worker leaves it where it is.
        sendResponse(lastTouch > startedAt ? Object.assign({ touched: true }, answer) : answer);
      });
    return true;
  });

  // ---- The history walk ----------------------------------------------------------------------------------------
  var WALK_MARKS = "bentoLinkedinSpans"; // conversation id -> its mark (see bentoLiCollect)
  var ARCHIVED_TRIES = "bentoLinkedinArchivedTries"; // conversation id -> {n, at}; kept, since a visit loads the page anew
  var WALK_OLD_MARKS = ["bentoLinkedinWalked", "bentoLinkedinCollected", "bentoLinkedinHistory"]; // marked too much
  var WALK_PAUSE_MS = 4 * 1000;
  var WALK_OLDER_PAGES = 3; // new to Bento, for one conversation in one pass
  var DAY_S = 24 * 60 * 60;
  var SETTLED_LOOKS = 8; // about 3 seconds with no more messages coming
  var HEARD_MS = 8 * 1000; // how long a message may be on screen before its data has come
  var misses = Object.create(null); // conversation id -> how often it was missed or unheard, since the page loaded

  // The time of the oldest message drawn. Not of the oldest heard: the page may have been further up before.
  function oldestDrawn(cid) {
    return bubblesOf(cid).reduce(function (oldest, b) { return Math.min(oldest, page.timeOf(b.urn)); }, Infinity);
  }

  var SCROLLED_MS = 1500; // for a page that is being drawn to start on what is above
  var TOP = ".msg-s-message-list__top-of-list";

  // Scroll to the top of the open conversation, which makes the page load what is above; resolves whether it did. The
  // page goes by the top coming into view, which Chrome tells it only while it draws the tab: not in a hidden one, nor in
  // a window that is covered, which still counts as visible. There a search tells it instead (a2968).
  function loadOlder(cid) {
    var list = Bento.q(pane(cid), LIST);
    if (!list) return Promise.resolve(false);
    var before = oldestDrawn(cid);
    list.scrollTop = -list.scrollHeight; // drawn from the bottom up: 0 is the newest message
    list.dispatchEvent(new Event("scroll")); // a hidden tab is sent none of its own
    var came = function () { return showing(cid) && oldestDrawn(cid) < before; };
    return until(document.hidden ? 0 : SCROLLED_MS, came).then(function (did) {
      if (did) return true;
      Bento.markSeen(TOP);
      return until(5 * 1000, came);
    });
  }

  // Whether Bento knows every message drawn. LinkedIn can draw one from what it kept, which Bento never hears of.
  function allKnown(cid) {
    return bubblesOf(cid).every(function (b) { return page.conversationOf(b.urn); });
  }

  // Resolves whether Bento has stored everything the page has given it.
  function stored() {
    return Promise.race([
      new Promise(function (resolve) { Bento.syncNow({ onStored: resolve }); }),
      wait(15 * 1000).then(function () { return false; })
    ]);
  }

  // The account's oldest time to keep, 0 for all of it, or null when Bento can't say: it is down, so nothing could
  // be stored either.
  function lookbackCutoff() {
    return new Promise(function (resolve) {
      chrome.runtime.sendMessage({ type: "BENTO_LOOKBACK", account: "linkedin" }, function (days) {
        if (chrome.runtime.lastError || typeof days !== "number") resolve(null);
        else resolve(days ? Math.floor(Date.now() / 1000) - days * DAY_S : 0);
      });
    });
  }

  function isUnread(cid) {
    return page.conversations().some(function (c) { return c.id === cid && c.unread; });
  }

  // Open a conversation by its row in the list, in place. Its name has to be on one row only, and it must still be
  // read: someone may have written since the walk was planned. Resolves whether it came up.
  function openRow(conv) {
    if (isUnread(conv.id)) return Promise.resolve(false);
    var rows = page.listRows().filter(function (r) { return bentoLiLetters(r.name) === bentoLiLetters(conv.name); });
    if (rows.length !== 1 || !rows[0].link || rows[0].unread) return Promise.resolve(false);
    rows[0].link.click();
    return settled(conv);
  }

  // Resolves true once a conversation is shown and its messages have stopped coming, even if there is only one.
  function settled(conv) {
    var held = 0;
    var still = 0;
    return until(12 * 1000, function () {
      var now = showing(conv.id) ? page.messagesIn(conv.id).length : 0;
      still = now && now === held ? still + 1 : 0;
      held = now;
      return still >= SETTLED_LOOKS;
    });
  }

  // Open one conversation with ``open`` (openRow or settled) and go up it, a page at a time, until its history is all
  // in Bento, a few pages were new, or something stops it. The mark is saved after each page, and only for what Bento
  // has stored, so the next pass goes on from there. Getting back to there means passing the pages it has already;
  // those aren't counted. With a message on screen that Bento doesn't know nothing is marked, since the mark would
  // hide that gap for good.
  // Resolves "opened", "missed" when it wouldn't open, or "unheard" when it stopped at a message unknown to Bento.
  function walkOne(conv, open, marks, cutoff, stop) {
    var added = 0;
    var empty = 0; // tries in a row that brought nothing older
    function goUp() {
      return until(HEARD_MS, function () { return stop() || !showing(conv.id) || allKnown(conv.id); }).then(function () {
        if (!showing(conv.id)) return "opened";
        if (!allKnown(conv.id)) return stop() ? "opened" : "unheard";
        return keep(oldestDrawn(conv.id)); // taken now: what is drawn while Bento stores this isn't stored yet
      });
    }
    function keep(oldest) {
      return stored().then(function (kept) {
        if (!kept || !showing(conv.id)) return "opened";
        var stuck = empty > 1;
        var ended = stuck && !stop() && navigator.onLine;
        var isNew = !marks[conv.id] || oldest <= marks[conv.id].back;
        marks[conv.id] = bentoLiCollect(marks[conv.id], conv.ts, oldest, ended);
        var save = {};
        save[WALK_MARKS] = marks;
        return chrome.storage.local.set(save).then(function () {
          var spent = isNew && added >= WALK_OLDER_PAGES;
          if (stuck || spent || stop() || bentoLiCollected(marks[conv.id], conv.ts, cutoff)) return "opened";
          return wait(WALK_PAUSE_MS).then(function () { return stop() ? false : loadOlder(conv.id); }).then(function (came) {
            empty = came ? 0 : empty + 1;
            if (came && isNew) added++;
            return came ? wait(STEP_MS).then(goUp) : goUp();
          });
        });
      });
    }
    return open(conv).then(function (opened) {
      return opened ? goUp() : "missed";
    });
  }

  // Collect the archived conversation the worker has just loaded the page on. It counts as a failed try until it is
  // done, so one that breaks the page isn't loaded for ever. Resolves as walkOne does.
  function visit(cid, tries, marks, cutoff, stop) {
    var now = Math.floor(Date.now() / 1000);
    tries[cid] = { n: bentoLiFailures(tries[cid], now) + 1, at: now };
    return keepTries().then(function () {
      return until(12 * 1000, function () {
        return page.conversations().filter(function (c) { return c.id === cid; })[0];
      });
    }).then(function (conv) {
      return conv ? walkOne(conv, settled, marks, cutoff, stop) : "missed";
    }).then(function (how) {
      if (how !== "opened") return how;
      delete tries[cid];
      return keepTries().then(function () { return how; });
    });
    function keepTries() {
      var save = {};
      save[ARCHIVED_TRIES] = tries;
      return chrome.storage.local.set(save);
    }
  }

  // Collect ``cid``, the archived conversation the page was loaded on, or without one what the list's rows lead to.
  function walk(cid) {
    if (busyWith() || document.hasFocus() || !page.openConvId()) return;
    working = "walk";
    wanted = false;
    var home = page.openConvId();
    var startedAt = Date.now();
    var opened = 0;
    var missed = 0;
    var unheard = 0; // of those opened
    var archived = null; // the archived one to ask the worker for
    var count = function (how) {
      if (how === "missed") missed++;
      else opened++;
      if (how === "unheard") unheard++;
    };
    // He came back to the tab, has something for it to do, or the extension was reloaded: stop where it is.
    var stop = function () { return wanted || !Bento.alive() || lastTouch > startedAt || document.hasFocus(); };
    chrome.storage.local.remove(WALK_OLD_MARKS).then(function () {
      return Promise.all([chrome.storage.local.get(WALK_MARKS), lookbackCutoff(), chrome.storage.local.get(ARCHIVED_TRIES)]);
    }).then(function (known) {
      var marks = known[0][WALK_MARKS] || {};
      var cutoff = known[1];
      var tries = known[2][ARCHIVED_TRIES] || {};
      if (cutoff === null) return undefined;
      if (cid) return visit(cid, tries, marks, cutoff, stop).then(count);
      var plan = bentoLiWalkPlan(page.conversations(), page.listRows(), marks, misses, cutoff);
      if (plan.length < WALK_MOST) {
        var others = page.conversations().filter(function (c) { return plan.every(function (p) { return p.id !== c.id; }); });
        archived = bentoLiArchivedNext(others, marks, tries, cutoff, Math.floor(startedAt / 1000));
      }
      return plan.reduce(function (before, conv) {
        return before.then(function () {
          if (stop()) return undefined;
          return walkOne(conv, openRow, marks, cutoff, stop).then(function (how) {
            count(how);
            if (how !== "opened") misses[conv.id] = (misses[conv.id] || 0) + 1;
            return wait(WALK_PAUSE_MS);
          });
        });
      }, Promise.resolve());
    }).then(function () {
      if (cid) return undefined; // the worker takes the tab home
      var back = page.conversations().filter(function (c) { return c.id === home; })[0];
      if (back && !stop() && page.openConvId() !== home) return openRow(back);
      return undefined;
    }).catch(function (err) {
      console.warn("Bento: LinkedIn history walk stopped", err.name);
    }).then(function () {
      working = "";
      if (opened + missed && Bento.alive()) {
        chrome.runtime.sendMessage({
          type: "BENTO_DIAG", diag: { type: "linkedin-walk", opened: opened, missed: missed, unheard: unheard, archived: cid ? 1 : 0 }
        }, function () { void chrome.runtime.lastError; });
      }
      // Last of all: it loads this page anew.
      if (archived && !stop() && !isUnread(archived.id)) {
        chrome.runtime.sendMessage({ type: "BENTO_LI_VISIT", cid: archived.id }, function () { void chrome.runtime.lastError; });
      }
    });
  }

  // ---- Reading what a search found (a2968) -------------------------------------------------------------------
  // LinkedIn's answer names the conversations that match, and only opening one brings the message that does.
  var RESULTS_MOST = 10; // conversations opened for one search
  var RESULTS_MS = 90 * 1000; // for all of them; the worker waits a little longer (drivers.js)
  var RESULT_PAGES = 15; // older pages of one conversation, 20 messages each
  var RESULT_OPEN_MS = 8 * 1000;
  var FIRST_PAGE = 20; // messages LinkedIn gives at a time
  var BEGAN_SLACK_S = 5; // a conversation is started a moment before or after its first message

  // Open the results in LinkedIn's order, each already read, and go up each one to its start. A row has only a
  // name, so it is clicked only when every result it can be is read: what comes up can then be told by its id. A group
  // without a title is drawn as "Ann, Bob, and you", each name the start of a member's.
  // Resolves {whole: the ids read to their start, home: the conversation to go back to, at: the one left open}, ``home``
  // only when something was opened and he hasn't used the tab since.
  page.readResults = function () {
    var startedAt = Date.now();
    var home = page.openConvId();
    var whole = Object.create(null);
    var opened = Object.create(null);
    var tried = Object.create(null); // name -> how many of its rows were clicked
    var older = 0; // pages loaded, for the log
    var inHand = document.hasFocus() && Date.now() - lastTouch < IDLE_MS;
    wanted = false;
    var stop = function () {
      return wanted || inHand || lastTouch > startedAt || !Bento.alive() || Date.now() - startedAt > RESULTS_MS
        || page.composers().some(Bento.text);
    };
    // Go up to the start, a page at a time; ``got`` is how many messages the last one held. It is the start once the first
    // message is as old as the conversation, or nothing older comes after a page that wasn't full. After a full one
    // LinkedIn has more that it didn't give, so the conversation isn't read whole.
    function goUp(conv, pages, got, empty) {
      if (!showing(conv.id) || !allKnown(conv.id)) return false;
      if (conv.began !== null && oldestDrawn(conv.id) <= conv.began + BEGAN_SLACK_S) return true;
      if (empty > (got < FIRST_PAGE ? 0 : 1)) return got < FIRST_PAGE && navigator.onLine;
      if (pages >= RESULT_PAGES || stop()) return false;
      var drawnBefore = bubblesOf(conv.id).length;
      return loadOlder(conv.id).then(function (came) {
        if (!came) return goUp(conv, pages, got, empty + 1);
        older++;
        return until(HEARD_MS, function () { return !showing(conv.id) || allKnown(conv.id); })
          .then(function () { return goUp(conv, pages + 1, bubblesOf(conv.id).length - drawnBefore, 0); });
      });
    }
    function next() {
      if (Object.keys(opened).length >= RESULTS_MOST || stop()) return undefined;
      var results = page.searchResults(); // as they are now: somebody may have written since the last was opened
      var seen = Object.create(null);
      var named = []; // what the row can be
      var row = page.listRows(true).filter(function (r) {
        var name = bentoLiLetters(r.name);
        seen[name] = (seen[name] || 0) + 1;
        return r.link && !r.unread && seen[name] > (tried[name] || 0);
      }).filter(function (r) {
        var words = r.name.split(/,\s*(?:and\s+)?|\s+and\s+/).map(bentoLiLetters)
          .filter(function (w) { return w && w !== "you" && !/^\d+others?$/.test(w); });
        var fits = results.filter(function (c) {
          return bentoLiLetters(c.name) === bentoLiLetters(r.name) || (c.people.length > 1 && words.length > 0 && words.every(function (w) {
            return c.people.some(function (p) { return bentoLiLetters(p).indexOf(w) === 0; });
          }));
        });
        var safe = !named.length && fits.length > 0 && fits.every(function (c) { return !c.unread && !isUnread(c.id); });
        if (safe) named = fits;
        return safe;
      })[0];
      if (!row) return undefined;
      var key = bentoLiLetters(row.name);
      var held = 0;
      tried[key] = (tried[key] || 0) + 1;
      row.link.click();
      return until(RESULT_OPEN_MS, function () { // for it to come up, with all its messages known to Bento
        var conv = named.filter(function (c) { return c.id === page.openConvId() && !opened[c.id]; })[0];
        var count = conv && showing(conv.id) && allKnown(conv.id) ? bubblesOf(conv.id).length : 0;
        var steady = count > 0 && count === held;
        held = count;
        return steady ? conv : null;
      }).then(function (conv) {
        if (!conv) return undefined;
        opened[conv.id] = true;
        return Promise.resolve(goUp(conv, 0, bubblesOf(conv.id).length, 0)).then(function (all) { if (all) whole[conv.id] = true; });
      }).then(next);
    }
    return Promise.resolve().then(next).catch(function (err) {
      console.warn("Bento: LinkedIn search results not all read", err.name); // what was read still counts
    }).then(function () {
      var at = page.openConvId();
      return { whole: whole, at: at, opened: Object.keys(opened).length, older: older, tops: all(document, TOP).length,
        home: home && at !== home && lastTouch <= startedAt ? home : "" };
    });
  };

  // Only when the worker says so: it picks one LinkedIn tab every few minutes. Word that comes after ``before``
  // was held up, and another tab has been picked since.
  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "BENTO_LI_WALK" || !Bento.alive()) return;
    var walking = working;
    if (Date.now() <= message.before) walk(message.cid);
    sendResponse({ started: !walking && working === "walk" });
  });
})();

// The conversation id in a Bento thread id.
function bentoLiCidOf(threadId) {
  return String(threadId || "").replace(/^linkedin:/, "");
}

// The profile ids when a thread id's "conversation" is whom Scott picked for a new message: "new:<id>", or for a group
// "new:<id>,<id>". Else none.
function bentoLiPeopleOf(cid) {
  var picked = /^new:([\w-]+(?:,[\w-]+)*)$/.exec(cid);
  return picked ? picked[1].split(",") : [];
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { menuChoice: bentoLiMenuChoice, sameEmoji: bentoLiSameEmoji, walkPlan: bentoLiWalkPlan, cidOf: bentoLiCidOf, peopleOf: bentoLiPeopleOf };
}
