// Bento's Gmail send, run in a real browser against a stand-in for Gmail's page: who a message goes to, and
// that Send is not pressed when that isn't exactly who Bento shows. The stand-in keeps recipients the way
// Gmail does (read from it, a2821): a box per field, a chip per person, a reply's boxes folded behind a
// one-line summary, a paste to add and Backspace to take out. Words typed in a box stay there next to the chip they
// make, and a mailto: link opens a new message whose people arrive a moment later, both as seen in a Gmail loaded
// while hidden (a2906). It never reaches the real Gmail.
const { test, expect } = require("@playwright/test");
const fs = require("fs");
const path = require("path");

const EXTENSION = process.env.BENTO_EXTENSION_DIR || path.join(__dirname, "../../extension/chrome");
const THREAD = "1a2c43cf139689bc";
const DRAFT = { id: 1, kind: "reply", source: "gmail", account: "me@example.com", gmail_thread_id: THREAD,
  to: "ann@example.com", cc: "", subject: "Re: Plans", body: "Sounds good" };

// Runs in the page. ``open`` is the draft already in the conversation's reply box; ``stuck`` makes the boxes
// ignore typing and pasting, ``unpasted`` only pasting; ``links`` is what Gmail does with a mailto: link: it "opens" it,
// "ignores" it, or opens it "empty"; ``swap`` is a wrong suggestion Gmail takes instead of what was given; ``fixedSubject`` makes
// the subject go back to Gmail's own; ``unlisted`` is the search the conversation is shown only after, "never" for
// none; ``dead`` makes its row do nothing; ``controls`` are the reply buttons Gmail draws; ``deaf`` makes Send do
// nothing. ``worker`` is Bento's: it "answers", "refuses" when asked about pressing Send, or is "gone". ``look`` is
// when Scott opens the tab: once the reply box is "open", or as Bento asks to "press"; with ``types`` he types there.
// ``edit`` is the body changing at that last moment. ``slow`` stops the page's own timers, as in a long-hidden tab.
// ``again`` asks for the same message a second time while the first is under way. ``messages`` are the conversation's
// [{id, text}], folded but for the latest until "Expand all"; each has its own Reply, whose box quotes it.
function standIn({ thread, defaults, messages = [], open, stuck, unpasted, links = "opens", swap, fixedSubject, unlisted, dead, controls, deaf, worker = "answers", look, types, edit, slow }) {
  if (dead || deaf || unlisted === "never") { // Bento waits these out: let the page's clock run ten times as fast
    const [now, later, began] = [Date.now, window.setTimeout, Date.now()];
    Date.now = () => began + (now() - began) * 10;
    window.setTimeout = (fn, ms) => later(fn, ms / 10);
  }
  window.sent = [];
  window.discarded = [];
  let hidden = true;
  Object.defineProperty(document, "hidden", { get: () => hidden });
  const later = window.setTimeout.bind(window);
  if (slow) window.setTimeout = (fn, ms) => later(fn, ms >= 8000 ? ms : 60000);
  window.tick = (ms) => new Promise((done) => later(done, ms)); // the worker's clock, never slowed
  const opensTab = () => {
    hidden = false;
    const editor = document.querySelector("[g_editable]");
    // Playwright can't press a key at this exact moment, so the listener is handed one marked as his.
    if (types) window.his.forEach((fn) => fn({ type: "keydown", isTrusted: true, target: editor }));
  };
  window.his = [];
  const listen = document.addEventListener.bind(document);
  document.addEventListener = (type, fn, how) => { if (type === "keydown") window.his.push(fn); listen(type, fn, how); };
  document.hasFocus = () => false;
  ["focus", "blur", "focusin", "focusout"].forEach((type) => // a hidden tab gets no real focus events
    window.addEventListener(type, (e) => { if (e.isTrusted) e.stopImmediatePropagation(); }, true));
  window.heard = [];
  window.asked = [];
  const sendMessage = (message, reply) => {
    if (message.type !== "BENTO_GMAIL_PRESSING") return;
    window.asked.push(message.attempt);
    if (look === "press") opensTab();
    if (edit) document.querySelector("[g_editable]").innerText += edit;
    window.chrome.runtime.lastError = worker === "gone" ? { message: "The message port closed" } : null;
    reply(worker === "gone" ? undefined : { ok: worker === "answers" });
    window.chrome.runtime.lastError = null;
  };
  window.chrome = { runtime: { lastError: null, sendMessage, onMessage: { addListener: (fn) => window.heard.push(fn) } } };
  const main = document.querySelector('[role="main"]');
  const make = (html) => { const t = document.createElement("template"); t.innerHTML = html; return t.content.firstElementChild; };
  const people = (cell, name) => [...cell.querySelectorAll(`div[name="${name}"] [role="option"]`)].map((c) => c.dataset.hovercardId);

  window.compose = ({ id = "msg-a:r7", to = [], cc = [], bcc = [], subject = "", body = "" }, dialog) => {
    const cell = make(`<div ${dialog ? 'role="dialog"' : ""}><div tabindex="1" class="line"><span email="${to[0] || ""}">x</span></div>
      <span role="link" aria-label="Add Cc recipients">Cc</span>
      ${["to", "cc", "bcc"].map((n) => `<div name="${n}" hidden><div role="listbox"></div></div>`).join("")}
      <input type="hidden" name="draft"><input name="subjectbox"><div aria-label="Message Body" g_editable="true" contenteditable="true"></div>
      <div role="button" data-tooltip="Send">Send</div><div role="button" data-tooltip="Discard draft">x</div></div>`);
    const box = (name) => cell.querySelector(`div[name="${name}"]`);
    const chip = (name, address) => box(name).querySelector('[role="listbox"]').append(make(`<div role="option" data-hovercard-id="${address}">x</div>`));
    const typing = (name) => {
      const input = document.createElement("input");
      box(name).querySelector('[role="listbox"]').append(input);
      let chosen = null;
      box(name).addEventListener("keydown", (e) => {
        const chips = box(name).querySelectorAll('[role="option"]');
        if (stuck) return;
        if (e.key === "Enter" && e.target === input && input.value) chip(name, swap || input.value);
        if (e.key !== "Backspace") return;
        if (e.target === input && !input.value) chosen = chips[chips.length - 1];
        else if (e.target !== input && chosen) { chosen.remove(); chosen = null; }
      });
      input.addEventListener("paste", (e) => {
        if (stuck || unpasted) return;
        e.preventDefault();
        e.clipboardData.getData("text/plain").split(",").forEach((a) => chip(name, swap || a.trim()));
      });
    };
    typing("to");
    if (dialog) box("to").hidden = false;
    cell.querySelector(".line").addEventListener("focus", () => { box("to").hidden = false; });
    cell.querySelector("[aria-label^='Add Cc']").addEventListener("click", () => { box("cc").hidden = false; typing("cc"); });
    Object.entries({ to, cc, bcc }).forEach(([name, list]) => list.forEach((a) => chip(name, a)));
    cell.querySelector("[g_editable]").innerText = body;
    cell.querySelector("[name=draft]").value = "#" + id;
    cell.querySelector("[data-tooltip='Discard draft']").addEventListener("click", () => { window.discarded.push(id); cell.remove(); if (!dialog) window.controls(); });
    const title = cell.querySelector("[name=subjectbox]");
    title.value = subject;
    if (fixedSubject) title.addEventListener("input", () => { title.value = subject; });
    cell.querySelector("[data-tooltip='Send']").addEventListener("click", () => {
      if (deaf) return;
      window.sent.push({ to: people(cell, "to"), cc: people(cell, "cc"), subject: title.value, body: cell.querySelector("[g_editable]").innerText });
      cell.remove();
    });
    (dialog ? document.body : main).append(cell);
    if (look === "open") opensTab();
  };

  main.querySelector("tr:last-child").addEventListener("click", () => {
    if (dead) return;
    main.innerHTML = `<h2 data-legacy-thread-id="${thread}">Plans</h2><div tabindex="1"><span email="stranger@example.com">Stranger</span></div>`;
    if (open) window.compose(open);
    else window.controls();
  });
  const unfold = (shown) => shown.forEach(({ id, text }) => {
    const message = make(`<div data-legacy-message-id="${id}"><button aria-label="Reply">\u21a9</button><p>${text}</p></div>`);
    message.querySelector("button").addEventListener("click", () => window.compose({ subject: "Re: Plans", body: "\n> " + text, ...defaults }));
    main.append(message);
  });
  window.controls = () => {
    if (messages.length && !main.querySelector("[data-legacy-message-id]")) {
      const all = make('<button aria-label="Expand all"></button>');
      all.addEventListener("click", () => { all.remove(); unfold(messages.slice(0, -1)); });
      main.append(all);
      unfold(messages.slice(-1));
    }
    for (const drawn of controls || ["Reply", "Reply all", "Forward"].map((kind) => `<span class="ams">${kind}</span>`)) {
      const control = make(drawn);
      const kind = control.textContent;
      control.addEventListener("click", () => window.compose({ subject: "Re: Plans", ...(kind === "Forward" ? {} : defaults) }));
      main.append(control);
    }
  };
  const listed = main.querySelector("table");
  if (unlisted) {
    listed.remove();
    window.addEventListener("hashchange", () => { if (location.hash.includes(unlisted) && !main.children.length) main.append(listed); });
  }
  document.querySelector('[gh="cm"]').addEventListener("click", () => { window.buttoned = true; window.compose({}, true); });
  window.strays = []; // links left for Chrome to open, each a new tab
  window.addEventListener("click", (e) => later(() => { if (e.target.href && !e.defaultPrevented) window.strays.push(e.target.href); }), true);
  document.addEventListener("click", (e) => {
    if (!/^mailto:/.test(e.target.href || "") || e.defaultPrevented || links === "ignores") return;
    e.preventDefault();
    e.stopPropagation();
    const fields = new URLSearchParams(e.target.href.split("?")[1]);
    const list = (name) => (fields.get(name) || "").split(",").filter(Boolean).map((a) => swap || a);
    window.compose({ subject: fields.get("subject") }, true);
    const cell = document.querySelector('[role="dialog"]');
    if (links === "empty") return;
    later(() => {
      if (list("cc").length) cell.querySelector("[aria-label^='Add Cc']").click();
      ["to", "cc"].forEach((name) => list(name).forEach((a) => cell.querySelector(`div[name="${name}"] [role="listbox"]`)
        .append(make(`<div role="option" data-hovercard-id="${a}">x</div>`))));
    }, 400);
  });
}

// Hand Bento's Gmail script one draft to send; {result, sent, discarded}: its answer, what Gmail sent, and the
// ids of the drafts thrown away. ``saved`` is Gmail's drafts list, [{native, ts}]; ``cut`` says it isn't whole.
async function send(page, draft, { saved = [], cut = false, ...gmail } = {}) {
  await page.route("https://mail.google.com/**", (route) => route.fulfill({ contentType: "text/html",
    body: `<body><div gh="cm" role="button">Compose</div><div role="main"><table><tr onclick="window.sent.push('the wrong conversation')"><td><span data-legacy-thread-id="1a2c43cf00000000">Plans</span></td></tr><tr><td><span data-legacy-thread-id="${THREAD}">Plans</span></td></tr></table></div></body>` }));
  await page.goto("about:blank"); // the same address again would keep the last send's page
  await page.goto("https://mail.google.com/mail/u/0/#inbox");
  await page.evaluate(standIn, { thread: THREAD, defaults: { to: ["ann@example.com"] }, ...gmail });
  await page.evaluate(() => { window.Bento = { q: (el, sel) => el.querySelector(sel), attr: () => "", text: () => "", start() {}, bgTick: window.tick }; });
  await page.evaluate(([messages, whole]) => window.addEventListener("message", ({ data }) => { // Gmail's sync service
    if (data.bento !== "gm-req") return;
    const answer = data.kind === "list" ? { status: 200, whole, threads: [{ messages }] } : {};
    window.postMessage({ bento: "gm-resp", id: data.id, ...answer }, location.origin);
  }), [saved, !cut]);
  await page.addScriptTag({ content: fs.readFileSync(path.join(EXTENSION, "content.js"), "utf8") });
  const result = await page.evaluate(([d, again]) => new Promise((resolve) => {
    const ask = (attempt, answer) => window.heard.forEach((fn) => fn({ type: "BENTO_SEND_GMAIL", attempt, draft: d }, null, answer));
    ask("a1", resolve);
    if (again) ask("a2", (second) => { window.second = second; });
  }), [{ ...DRAFT, ...draft }, gmail.again]);
  return { result, ...await page.evaluate(() => ({ sent: window.sent, discarded: window.discarded })) };
}
// Several sends at once, each in a page of its own: a refusal takes seconds to be sure of.
const together = (context, cases, check) => Promise.all(cases.map(async ([draft, gmail, ...expected]) => {
  const page = await context.newPage();
  await check(await send(page, draft, gmail), page, ...expected);
  await page.close();
}));
const sentTo = ({ result, sent }) => { expect(result).toEqual({ ok: true, error: "" }); return sent.map((m) => [m.to, m.cc]); };
const notSent = ({ result, sent }, why) => {
  expect(sent).toEqual([]);
  expect([result.ok, !!result.retry]).toEqual([false, false]); // back to Scott as a draft, not tried again
  expect(result.error).toMatch(why);
};

test("a reply goes to exactly the To and Cc Bento shows, whoever Gmail put there", async ({ page }) => {
  expect(sentTo(await send(page, {}))).toEqual([[["ann@example.com"], []]]);
  const edited = { to: '"Lee, Kim" <kim@example.com>', cc: "Bob <bob@example.com>, cy@example.com" };
  const out = await send(page, edited);
  expect(sentTo(out)).toEqual([[["kim@example.com"], ["bob@example.com", "cy@example.com"]]]);
  expect(out.sent[0].body).toContain("Sounds good");
  // Reply all: someone he took off Bento's Cc doesn't get it because Gmail had them.
  expect(sentTo(await send(page, { kind: "reply_all", cc: "bob@example.com" },
    { defaults: { to: ["ann@example.com"], cc: ["bob@example.com", "cy@example.com"] } }))).toEqual([[["ann@example.com"], ["bob@example.com"]]]);
});

test("a new message and a forward go to exactly their To and Cc too", async ({ page }) => {
  for (const kind of ["compose", "forward"]) {
    expect(sentTo(await send(page, { kind, to: "ann@example.com, bob@example.com", cc: "cy@example.com" })))
      .toEqual([[["ann@example.com", "bob@example.com"], ["cy@example.com"]]]);
  }
});

test("a new message opens with its people in it, and is filled in by hand when Gmail won't do that (a2906)", async ({ context }) => {
  const draft = { kind: "compose", to: '"Lee, Kim" <kim+bento@example.com>, bob@example.com', cc: "cy@example.com", subject: "A&B? +1" };
  await together(context, [
    [draft, {}, undefined],
    [draft, { unpasted: true }, undefined], // nothing but the link puts anyone in
    [draft, { links: "ignores" }, true],
    [draft, { links: "empty" }, undefined],
  ], async (out, page, buttoned) => {
    expect(sentTo(out)).toEqual([[["kim+bento@example.com", "bob@example.com"], ["cy@example.com"]]]);
    expect(out.sent[0].subject).toBe("A&B? +1");
    expect(await page.evaluate(() => [window.buttoned, window.strays])).toEqual([buttoned, []]);
    await expect(page.locator('a[href^="mailto:"]')).toHaveCount(0);
  });
});

test("Send is not pressed when Gmail shows anyone else, or its recipients can't be read", async ({ context }) => {
  await together(context, [
    [{ to: "kim@example.com" }, { swap: "kimberly@example.com" }, /aren't the ones Bento shows/],
    [{}, { defaults: { to: ["ann@example.com"], bcc: ["eve@example.com"] } }, /aren't the ones Bento shows/],
    [{ to: "kim@example.com" }, { stuck: true }, /^To field not found or not editable/],
    [{ kind: "compose", to: "kim@example.com" }, { swap: "kimberly@example.com" }, /aren't the ones Bento shows/],
    [{ kind: "forward", to: "kim@example.com" }, { unpasted: true }, /^Gmail didn't take the addresses for To$/],
    [{ cc: "kim@example.com" }, { unpasted: true }, /^Gmail didn't take the addresses for Cc$/],
    [{ to: "Kim" }, {}, /isn't an email address/],
    [{ to: "" }, {}, /nobody in To/],
  ], (out, _page, why) => notSent(out, why));
});

// Bento's own copy of the draft in Gmail: as Bento last saved it, as the box shows it, and in Gmail's list.
const HELD = { id: "msg-a:r42", saved_ms: 777, to: "Ann <ann@example.com>", cc: "", subject: "Re: Plans", body: "Sounds good" };
const OPEN = { id: HELD.id, to: ["ann@example.com"], subject: HELD.subject, body: HELD.body };
const SAVED = [{ native: HELD.id, ts: HELD.saved_ms }];

test("Bento's own unchanged copy in Gmail is sent as it is, or replaced when the draft has moved on", async ({ page }) => {
  const asIs = await send(page, { gmail_copy: true, gmail_copy_held: HELD }, { open: OPEN, saved: SAVED });
  expect([sentTo(asIs), asIs.discarded]).toEqual([[[["ann@example.com"], []]], []]);
  const edited = { to: "kim@example.com", cc: "bob@example.com", body: "On second thought", gmail_copy: false, gmail_copy_held: HELD };
  const replaced = await send(page, edited, { open: OPEN, saved: SAVED });
  expect(replaced.discarded).toEqual([HELD.id]);
  expect(replaced.sent).toEqual([{ to: ["kim@example.com"], cc: ["bob@example.com"], subject: "Re: Plans", body: "On second thought" }]);
  // Refused after the old copy went: Bento is told, so it can save a new one.
  const refused = await send(page, edited, { open: OPEN, saved: SAVED, swap: "kimberly@example.com" });
  notSent(refused, /aren't the ones Bento shows/);
  expect([refused.result.copy_gone, refused.discarded]).toEqual([true, [HELD.id, "msg-a:r7"]]);
});

test("Send is pressed only with the worker's word that this try still stands, and with the words Bento wrote (a2832)", async ({ context }) => {
  const out = await send(await context.newPage(), {});
  expect(sentTo(out).length).toBe(1);
  await together(context, [
    [{}, { worker: "refuses" }, /took too long/], // the worker gave up on it: the message is in the queue again
    [{}, { worker: "gone" }, /took too long/],
    [{}, { edit: " or not" }, /message in Gmail changed/],
  ], (refused, _page, why) => {
    notSent(refused, why);
    expect([refused.result.maybe_sent, refused.discarded]).toEqual([undefined, ["msg-a:r7"]]);
  });
});

test("once Scott opens the tab Bento stops: what it wrote is cleared away and the message waits (a2832)", async ({ context }) => {
  await together(context, [[{}, { look: "open" }], [{}, { look: "press" }], [{ kind: "compose" }, { look: "press" }]], (out) => {
    expect(out).toEqual({ result: { ok: false, retry: true, error: "Gmail tab is in view" }, sent: [], discarded: ["msg-a:r7"] });
  });
  // Bento's own copy, already in Gmail, stays where it was.
  await together(context, [[{ gmail_copy: true, gmail_copy_held: HELD }, { open: OPEN, saved: SAVED, look: "press" }]], (out) => {
    expect([out.result.retry, out.sent, out.discarded]).toEqual([true, [], []]);
  });
});

test("a message Scott typed in is his to finish: not sent, not thrown away, not tried again (a2832)", async ({ context }) => {
  await together(context, [[{}, { look: "press", types: true }]], async (out, page) => {
    notSent(out, /you opened Gmail while Bento was writing it; an unfinished draft is left in Gmail/);
    expect(out.discarded).toEqual([]);
    await expect(page.locator("[g_editable]")).toHaveCount(1);
  });
});

test("a second try waits while the first is still under way in the tab (a2832)", async ({ page }) => {
  expect(sentTo(await send(page, {}, { again: true })).length).toBe(1);
  expect(await page.evaluate(() => [window.second.ok, window.second.retry])).toEqual([false, true]);
});

test("a Send that Gmail never confirms may have gone out, and says so (a2832)", async ({ page }) => {
  const { result } = await send(page, {}, { deaf: true });
  expect(result).toEqual({ ok: false, maybe_sent: true, error: "Gmail did not confirm the send; check Sent before retrying" });
});

test("a send doesn't depend on the page's own timers, which Chrome slows in a long-hidden tab (a2832)", async ({ page }) => {
  const began = Date.now();
  expect(sentTo(await send(page, {}, { slow: true })).length).toBe(1);
  expect(Date.now() - began).toBeLessThan(20000);
});

test("a draft in Gmail that differs in anything from what Bento put there is left alone", async ({ context }) => {
  const changes = [
    { open: { ...OPEN, body: "Sounds good, but" } }, { open: { ...OPEN, to: ["old@example.com"] } }, { open: { ...OPEN, cc: ["old@example.com"] } },
    { open: { ...OPEN, bcc: ["old@example.com"] } }, { open: { ...OPEN, subject: "Re: Old" } }, { open: { ...OPEN, id: "msg-a:r9" } },
    { open: { ...OPEN, to: [""] } }, // who it goes to can't be read
    { saved: [{ native: HELD.id, ts: 778 }] }, // edited in Gmail in a way the box doesn't show, like an attachment
    { saved: [] },
  ];
  for (const gmail_copy of [true, false]) {
    const cases = changes.map((change) => [{ gmail_copy, gmail_copy_held: HELD }, { open: OPEN, saved: SAVED, ...change }]);
    if (!gmail_copy) cases.push([{ gmail_copy, gmail_copy_held: null }, { open: OPEN, saved: SAVED }]);
    await together(context, cases, async (out, page) => {
      notSent(out, /different draft open/);
      expect([out.discarded, out.result.copy_gone]).toEqual([[], undefined]);
      await expect(page.locator("[g_editable]")).toHaveText(/^Sounds good/);
    });
  }
});

test("a message goes with exactly the subject Bento shows, or not at all", async ({ page }) => {
  for (const kind of ["reply", "forward", "compose"]) {
    const out = await send(page, { kind, subject: "New plans" });
    expect([out.result.ok, out.sent[0].subject]).toEqual([true, "New plans"]);
  }
  const found = await send(page, { subject: "New plans" }, { unlisted: "after%3A" }); // no search by that subject finds it
  expect([found.result.ok, found.sent[0].subject]).toEqual([true, "New plans"]);
  notSent(await send(page, { subject: "New plans" }, { fixedSubject: true }), /subject in Gmail isn't/);
});

test("a conversation is opened by its own row, found by its subject if need be, or the reply isn't sent", async ({ context }) => {
  const right = [[["ann@example.com"], []]];
  await together(context, [
    [{}, {}],
    [{}, { unlisted: "subject%3A%22Re%3A%20Plans%22" }],
  ], (out) => expect(sentTo(out)).toEqual(right));
  await together(context, [
    [{}, { unlisted: "never" }, /could not find the conversation/],
    [{ subject: "" }, { unlisted: "never" }, /could not find the conversation/],
    [{}, { dead: true }, /found the conversation row but it did not open/],
  ], (out, _page, why) => notSent(out, why));
});

test("the reply button is found by its words wherever Gmail draws it, and never guessed", async ({ context }) => {
  const buttons = (...names) => names.map((name) => `<div role="button">${name}</div>`);
  await together(context, [
    [{}, { controls: buttons("Reply", "Forward") }],
    [{}, { controls: ['<div role="link" aria-label="Reply"></div>'] }],
    [{ kind: "reply_all" }, { controls: buttons("Reply", "Forward") }], // to one person, Gmail has no Reply all
  ], (out) => expect(sentTo(out)).toEqual([[["ann@example.com"], []]]));
  await together(context, [
    [{ kind: "reply_all", cc: "bob@example.com" }, { controls: ['<span class="ams">Reply</span>'] }, /no reply_all control found \(controls: Reply\)/],
    [{}, { controls: buttons("Antworten") }, /no reply control found \(controls: none of 2 buttons\)/],
  ], (out, _page, why) => notSent(out, why));
});

test("Reply all right after his own answer to one person goes to everyone, and doesn't quote that answer (a2956)", async ({ context }) => {
  const draft = { kind: "reply_all", cc: "bob@example.com, cy@example.com", reply_to_message_id: "a1" };
  const messages = [{ id: "a1", text: "Lunch, all?" }, { id: "a2", text: "Just to you, Ann" }];
  const controls = ["Reply", "Forward"].map((name) => `<span class="ams">${name}</span>`); // what Gmail draws there
  await together(context, [
    [draft, { messages, controls }],
    [{ ...draft, gmail_copy: false, gmail_copy_held: HELD }, { messages, controls, open: OPEN, saved: SAVED }], // an older copy made way
  ], (out) => {
    expect([out.result.ok, out.sent.map((m) => [m.to, m.cc])]).toEqual([true, [[["ann@example.com"], ["bob@example.com", "cy@example.com"]]]]);
    expect(out.sent[0].body).toContain("Lunch, all?");
    expect(out.sent[0].body).not.toContain("Just to you");
  });
  // The message it answers is not in the conversation: nothing is guessed.
  await together(context, [[{ ...draft, reply_to_message_id: "a9" }, { messages, controls }, /no reply_all control found/]],
    (out, _page, why) => notSent(out, why));
});

test("a refused message leaves nothing of Bento's in Gmail, and nobody else's draft is touched", async ({ page, context }) => {
  const refused = { swap: "kimberly@example.com" };
  for (const kind of ["reply", "compose"]) {
    const out = await send(page, { kind, to: "kim@example.com" }, refused);
    notSent(out, /aren't the ones Bento shows$/);
    expect(out.discarded).toEqual(["msg-a:r7"]);
    await expect(page.locator("[g_editable]")).toHaveCount(0); // so the next try starts clean
  }
  await together(context, [
    // Pressing Reply brought up a draft that was in Gmail already: not a word is typed into it.
    [{}, { saved: [{ native: "msg-a:r7", ts: 5 }] }, /different draft open/],
    // The list was cut off, so whose draft this is can't be told.
    [{ to: "kim@example.com" }, { ...refused, cut: true }, /aren't the ones Bento shows/],
  ], (out, _page, why) => {
    notSent(out, why);
    expect(out.discarded).toEqual([]);
  });
});

// Gmail's list as the row reader sees it, one row per ``rows`` entry {thread, last, mail, from}: its latest
// message, and its latest that isn't a draft ("" for none), as Gmail names them on the row.
async function readRows(page, rows) {
  const html = rows.map((r) => `<tr class="zA yO"><td class="yX"><div class="yW">${r.from}</div></td>
    <td class="xY"><div class="y6"><span class="bog"><span data-thread-id="#thread-f:1" data-legacy-thread-id="${r.thread}"
      data-legacy-last-message-id="${r.last}" ${r.mail === undefined ? "" : `data-legacy-last-non-draft-message-id="${r.mail}"`}>Plans</span></span></div>
    <span class="y2"> - Sounds good</span></td><td class="xW"><span title="Wed, Dec 30, 2026, 7:43 AM">7:43 AM</span></td></tr>`).join("");
  await page.route("https://mail.google.com/**", (route) => route.fulfill({ contentType: "text/html",
    body: `<body><a aria-label="Google Account: Me (me@example.com)"></a><div role="main"><table>${html}</table></div></body>` }));
  await page.goto("https://mail.google.com/mail/u/0/#inbox");
  await page.evaluate(() => {
    window.chrome = { runtime: { lastError: null, sendMessage() {}, onMessage: { addListener() {} } } };
    window.Bento = { MAX_ROWS: 200, q: (el, sel) => el && el.querySelector(sel), attr: (el, name) => (el && el.getAttribute(name)) || "",
      text: (el) => ((el && el.textContent) || "").trim(), start(_source, scrape) { window.scrape = scrape; } };
  });
  await page.addScriptTag({ content: fs.readFileSync(path.join(EXTENSION, "content.js"), "utf8") });
  return page.evaluate(() => window.scrape().messages.map((m) => [m.source_thread_id, m.source_message_id]));
}

test("a row whose latest message is an unsent draft is not read as mail", async ({ page }) => {
  const me = '<span class="yP" email="me@example.com" name="me">me</span>';
  const ann = '<span class="yP" email="ann@example.com" name="Ann">Ann</span>';
  const draft = '<span class="yP boq">Draft</span>';
  expect(await readRows(page, [
    { thread: "a1", last: "b1", mail: "b1", from: ann },
    { thread: "a2", last: "b9", mail: "b2", from: `${ann}, ${draft}` }, // a reply not sent yet: Bento's copy or his own
    { thread: "a3", last: "b3", mail: "", from: draft }, // a new message not sent yet
    { thread: "a5", last: "b5", from: `${me}, ${draft}` }, // Gmail names no such id: its own word for it does
    { thread: "a4", last: "b4", mail: "b4", from: me },
  ])).toEqual([["a1", "b1"], ["a4", "b4"]]);
});
