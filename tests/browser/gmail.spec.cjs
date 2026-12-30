// Bento's Gmail send, run in a real browser against a stand-in for Gmail's page: who a message goes to, and
// that Send is not pressed when that isn't exactly who Bento shows. The stand-in keeps recipients the way
// Gmail does (read from it, a2821): a box per field, a chip per person, a reply's boxes folded behind a
// one-line summary, Enter to add and Backspace to take out. It never reaches the real Gmail.
const { test, expect } = require("@playwright/test");
const fs = require("fs");
const path = require("path");

const EXTENSION = process.env.BENTO_EXTENSION_DIR || path.join(__dirname, "../../extension/chrome");
const THREAD = "1a2c43cf139689bc";
const DRAFT = { id: 1, kind: "reply", source: "gmail", account: "me@example.com", gmail_thread_id: THREAD,
  to: "ann@example.com", cc: "", subject: "Re: Plans", body: "Sounds good" };

// Runs in the page. ``open`` is the draft already in the conversation's reply box; ``stuck`` makes the boxes
// ignore typing; ``swap`` is a wrong suggestion Gmail takes instead of what was typed; ``fixedSubject`` makes
// the subject go back to Gmail's own; ``unlisted`` is the search the conversation is shown only after, "never" for
// none; ``dead`` makes its row do nothing; ``controls`` are the reply buttons Gmail draws.
function standIn({ thread, defaults, open, stuck, swap, fixedSubject, unlisted, dead, controls }) {
  if (dead || unlisted === "never") { // Bento waits these out: let the page's clock run ten times as fast
    const [now, later, began] = [Date.now, window.setTimeout, Date.now()];
    Date.now = () => began + (now() - began) * 10;
    window.setTimeout = (fn, ms) => later(fn, ms / 10);
  }
  window.sent = [];
  window.discarded = [];
  Object.defineProperty(document, "hidden", { get: () => true });
  document.hasFocus = () => false;
  ["focus", "blur", "focusin", "focusout"].forEach((type) => // a hidden tab gets no real focus events
    window.addEventListener(type, (e) => { if (e.isTrusted) e.stopImmediatePropagation(); }, true));
  window.heard = [];
  window.chrome = { runtime: { lastError: null, sendMessage() {}, onMessage: { addListener: (fn) => window.heard.push(fn) } } };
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
        if (e.key === "Enter" && e.target === input && input.value) { chip(name, swap || input.value); input.value = ""; }
        if (e.key !== "Backspace") return;
        if (e.target === input && !input.value) chosen = chips[chips.length - 1];
        else if (e.target !== input && chosen) { chosen.remove(); chosen = null; }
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
      window.sent.push({ to: people(cell, "to"), cc: people(cell, "cc"), subject: title.value, body: cell.querySelector("[g_editable]").innerText });
      cell.remove();
    });
    (dialog ? document.body : main).append(cell);
  };

  main.querySelector("tr:last-child").addEventListener("click", () => {
    if (dead) return;
    main.innerHTML = `<h2 data-legacy-thread-id="${thread}">Plans</h2><div tabindex="1"><span email="stranger@example.com">Stranger</span></div>`;
    if (open) window.compose(open);
    else window.controls();
  });
  window.controls = () => {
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
  document.querySelector('[gh="cm"]').addEventListener("click", () => window.compose({}, true));
}

// Hand Bento's Gmail script one draft to send; {result, sent, discarded}: its answer, what Gmail sent, and the
// ids of the drafts thrown away. ``saved`` is Gmail's drafts list, [{native, ts}]; ``cut`` says it isn't whole.
async function send(page, draft, { saved = [], cut = false, ...gmail } = {}) {
  await page.route("https://mail.google.com/**", (route) => route.fulfill({ contentType: "text/html",
    body: `<body><div gh="cm" role="button">Compose</div><div role="main"><table><tr onclick="window.sent.push('the wrong conversation')"><td><span data-legacy-thread-id="1a2c43cf00000000">Plans</span></td></tr><tr><td><span data-legacy-thread-id="${THREAD}">Plans</span></td></tr></table></div></body>` }));
  await page.goto("about:blank"); // the same address again would keep the last send's page
  await page.goto("https://mail.google.com/mail/u/0/#inbox");
  await page.evaluate(standIn, { thread: THREAD, defaults: { to: ["ann@example.com"] }, ...gmail });
  await page.evaluate(() => { window.Bento = { q: (el, sel) => el.querySelector(sel), attr: () => "", text: () => "", start() {} }; });
  await page.evaluate(([messages, whole]) => window.addEventListener("message", ({ data }) => { // Gmail's sync service
    if (data.bento !== "gm-req") return;
    const answer = data.kind === "list" ? { status: 200, whole, threads: [{ messages }] } : {};
    window.postMessage({ bento: "gm-resp", id: data.id, ...answer }, location.origin);
  }), [saved, !cut]);
  await page.addScriptTag({ content: fs.readFileSync(path.join(EXTENSION, "content.js"), "utf8") });
  const result = await page.evaluate((d) => new Promise((resolve) =>
    window.heard.forEach((fn) => fn({ type: "BENTO_SEND_GMAIL", draft: d }, null, resolve))), { ...DRAFT, ...draft });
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

test("Send is not pressed when Gmail shows anyone else, or its recipients can't be read", async ({ context }) => {
  await together(context, [
    [{ to: "kim@example.com" }, { swap: "kimberly@example.com" }, /aren't the ones Bento shows/],
    [{}, { defaults: { to: ["ann@example.com"], bcc: ["eve@example.com"] } }, /aren't the ones Bento shows/],
    [{ to: "kim@example.com" }, { stuck: true }, /^To field not found or not editable/],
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
