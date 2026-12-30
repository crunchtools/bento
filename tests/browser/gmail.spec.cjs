// Bento's Gmail send, run in a real browser against a stand-in for Gmail's page: who a message goes to, and
// that Send is not pressed when that isn't exactly who Bento shows. The stand-in keeps recipients the way
// Gmail does (read from it, a2821): a box per field, a chip per person, a reply's boxes folded behind a
// one-line summary, Enter to add and Backspace to take out. It never reaches the real Gmail.
const { test, expect } = require("@playwright/test");
const fs = require("fs");
const path = require("path");

const EXTENSION = process.env.BENTO_EXTENSION_DIR || path.join(__dirname, "../../extension/chrome");
const THREAD = "1a2c43cf139689bc";
const DRAFT = { id: 1, kind: "reply", source: "gmail", account: "me@x.com", gmail_thread_id: THREAD,
  to: "ann@x.com", cc: "", subject: "Re: Plans", body: "Sounds good" };

// Runs in the page. ``open`` is the draft already in the conversation's reply box; ``stuck`` makes the boxes
// ignore typing; ``swap`` is a wrong suggestion Gmail takes instead of what was typed; ``fixedSubject`` makes
// the subject go back to Gmail's own; ``unlisted`` shows the conversation only once a search by date finds it.
function standIn({ thread, defaults, open, stuck, swap, fixedSubject, unlisted }) {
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
    cell.querySelector("[data-tooltip='Discard draft']").addEventListener("click", () => { window.discarded.push(id); cell.remove(); });
    const title = cell.querySelector("[name=subjectbox]");
    title.value = subject;
    if (fixedSubject) title.addEventListener("input", () => { title.value = subject; });
    cell.querySelector("[data-tooltip='Send']").addEventListener("click", () => {
      window.sent.push({ to: people(cell, "to"), cc: people(cell, "cc"), subject: title.value, body: cell.querySelector("[g_editable]").innerText });
      cell.remove();
    });
    (dialog ? document.body : main).append(cell);
  };

  main.querySelector("tr").addEventListener("click", () => {
    main.innerHTML = `<h2 data-legacy-thread-id="${thread}">Plans</h2><div tabindex="1"><span email="stranger@x.com">Stranger</span></div>`;
    if (open) { window.compose(open); return; }
    for (const kind of ["Reply", "Reply all", "Forward"]) {
      const control = make(`<span class="ams">${kind}</span>`);
      control.addEventListener("click", () => window.compose({ subject: "Re: Plans", ...(kind === "Forward" ? {} : defaults) }));
      main.append(control);
    }
  });
  const listed = main.querySelector("table");
  if (unlisted) {
    listed.remove();
    window.addEventListener("hashchange", () => { if (/after%3A\d+/.test(location.hash) && !main.children.length) main.append(listed); });
  }
  document.querySelector('[gh="cm"]').addEventListener("click", () => window.compose({}, true));
}

// Hand Bento's Gmail script one draft to send; {result, sent, discarded}: its answer, what Gmail sent, and the
// ids of the drafts thrown away. ``saved`` is Gmail's drafts list, [{native, ts}]; ``cut`` says it isn't whole.
async function send(page, draft, { saved = [], cut = false, ...gmail } = {}) {
  await page.route("https://mail.google.com/**", (route) => route.fulfill({ contentType: "text/html",
    body: `<body><div gh="cm" role="button">Compose</div><div role="main"><table><tr><td><span data-legacy-thread-id="${THREAD}">Plans</span></td></tr></table></div></body>` }));
  await page.goto("about:blank"); // the same address again would keep the last send's page
  await page.goto("https://mail.google.com/mail/u/0/#inbox");
  await page.evaluate(standIn, { thread: THREAD, defaults: { to: ["ann@x.com"] }, ...gmail });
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
const sentTo = ({ result, sent }) => { expect(result).toEqual({ ok: true, error: "" }); return sent.map((m) => [m.to, m.cc]); };
const notSent = ({ result, sent }, why) => {
  expect(sent).toEqual([]);
  expect([result.ok, !!result.retry]).toEqual([false, false]); // back to Scott as a draft, not tried again
  expect(result.error).toMatch(why);
};

test("a reply goes to exactly the To and Cc Bento shows, whoever Gmail put there", async ({ page }) => {
  expect(sentTo(await send(page, {}))).toEqual([[["ann@x.com"], []]]);
  const edited = { to: '"Lee, Kim" <kim@x.com>', cc: "Bob <bob@x.com>, cy@x.com" };
  const out = await send(page, edited);
  expect(sentTo(out)).toEqual([[["kim@x.com"], ["bob@x.com", "cy@x.com"]]]);
  expect(out.sent[0].body).toContain("Sounds good");
  // Reply all: someone he took off Bento's Cc doesn't get it because Gmail had them.
  expect(sentTo(await send(page, { kind: "reply_all", cc: "bob@x.com" },
    { defaults: { to: ["ann@x.com"], cc: ["bob@x.com", "cy@x.com"] } }))).toEqual([[["ann@x.com"], ["bob@x.com"]]]);
});

test("a new message and a forward go to exactly their To and Cc too", async ({ page }) => {
  for (const kind of ["compose", "forward"]) {
    expect(sentTo(await send(page, { kind, to: "ann@x.com, bob@x.com", cc: "cy@x.com" })))
      .toEqual([[["ann@x.com", "bob@x.com"], ["cy@x.com"]]]);
  }
});

test("Send is not pressed when Gmail shows anyone else, or its recipients can't be read", async ({ page }) => {
  notSent(await send(page, { to: "kim@x.com" }, { swap: "kimberly@x.com" }), /aren't the ones Bento shows/);
  notSent(await send(page, {}, { defaults: { to: ["ann@x.com"], bcc: ["eve@x.com"] } }), /aren't the ones Bento shows/);
  notSent(await send(page, { to: "kim@x.com" }, { stuck: true }), /^To field not found or not editable/);
  notSent(await send(page, { to: "Kim" }), /isn't an email address/);
  notSent(await send(page, { to: "" }), /nobody in To/);
});

test("the copy already open in Gmail is sent only while its words and its people are Bento's", async ({ page }) => {
  const open = { to: ["ann@x.com"], subject: "Re: Plans", body: DRAFT.body };
  expect(sentTo(await send(page, { gmail_copy: true }, { open }))).toEqual([[["ann@x.com"], []]]);
  notSent(await send(page, { gmail_copy: true }, { open: { ...open, to: ["old@x.com"] } }), /aren't the ones Bento shows/);
  notSent(await send(page, { gmail_copy: true }, { open: { ...open, cc: ["old@x.com"] } }), /aren't the ones Bento shows/);
  notSent(await send(page, { gmail_copy: true }, { open: { ...open, to: [""] } }), /couldn't read who/);
  notSent(await send(page, { gmail_copy: false }, { open }), /different draft open/);
  expect(await page.locator("[g_editable]").innerText()).toBe(DRAFT.body); // his draft is still there, untouched
});

test("a message goes with exactly the subject Bento shows, or not at all", async ({ page }) => {
  for (const kind of ["reply", "forward", "compose"]) {
    const out = await send(page, { kind, subject: "New plans" });
    expect([out.result.ok, out.sent[0].subject]).toEqual([true, "New plans"]);
  }
  const found = await send(page, { subject: "New plans" }, { unlisted: true }); // no search by that subject finds it
  expect([found.result.ok, found.sent[0].subject]).toEqual([true, "New plans"]);
  notSent(await send(page, { subject: "New plans" }, { fixedSubject: true }), /subject in Gmail isn't/);
  const open = { to: ["ann@x.com"], subject: "Re: Old plans", body: DRAFT.body };
  notSent(await send(page, { gmail_copy: true }, { open }), /subject in Gmail isn't/);
});

test("a refused message leaves nothing of Bento's in Gmail, and nobody else's draft is touched", async ({ page }) => {
  const refused = { swap: "kimberly@x.com" };
  for (const kind of ["reply", "compose"]) {
    const out = await send(page, { kind, to: "kim@x.com" }, refused);
    notSent(out, /aren't the ones Bento shows$/);
    expect(out.discarded).toEqual(["msg-a:r7"]);
    await expect(page.locator("[g_editable]")).toHaveCount(0); // so the next try starts clean
  }
  // Pressing Reply brought up a draft that was in Gmail already: not a word is typed into it.
  const his = await send(page, {}, { saved: [{ native: "msg-a:r7", ts: 5 }] });
  notSent(his, /different draft open/);
  // The list was cut off, so whose draft this is can't be told.
  const unsure = await send(page, { to: "kim@x.com" }, { ...refused, cut: true });
  notSent(unsure, /aren't the ones Bento shows/);
  // The copy Gmail had open is not one Bento opened.
  const open = { to: ["old@x.com"], subject: "Re: Plans", body: DRAFT.body };
  const copy = await send(page, { gmail_copy: true }, { open });
  for (const out of [his, unsure, copy]) expect(out.discarded).toEqual([]);
});
