// The compose editor's To-picker (web/static/app-compose.js), run in a stub page. A name in the picker decides
// which conversation a message goes into, so the names must always belong to the account it is sent from.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { linkedinComposeTarget } = require("../../web/static/app.js");

const SOURCE = fs.readFileSync(path.join(__dirname, "../../web/static/app-compose.js"), "utf8");
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** The editor with a new message open; `ask(url)` answers each GET, `pick(kind)` changes From. */
function editor(ask) {
  const list = { textContent: "", names: [], appendChild(opt) { this.names.push(opt.value); } };
  Object.defineProperty(list, "textContent", { set() { this.names = []; } });
  const toasts = [];
  const page = vm.createContext({
    showToast: (text) => toasts.push(text),
    console: { warn: () => null }, setTimeout: () => 0, clearTimeout: () => null, getJSON: ask,
    editorFrom: { value: "" },
    document: { getElementById: (id) => (id === "editor-to-list" ? list : null), createElement: () => ({}) },
  });
  vm.runInContext(SOURCE, page);
  vm.runInContext(`const fillForReal = fillEditorFields; fillEditorFields = scheduleEditorSave = function () {}; currentDraft = { id: 1, kind: "compose" };
    accountKindByAddress = { fb: "messenger", li: "linkedin", mail: "gmail" };`, page);
  return {
    page,
    list,
    toasts,
    pick(address) { page.editorFrom.value = address; return vm.runInContext("onEditorFromChange()", page); },
    target: () => ({ ...vm.runInContext("messengerRecipients", page)[0] }),
    close: () => vm.runInContext("currentDraft = null", page),
  };
}

const MESSENGER = { recipients: [{ name: "Ned Porter", thread_id: "messenger:9" }] };
const LINKEDIN = { recipients: [{ name: "Ned Porter", thread_id: "linkedin:2-abc" }] };
const byUrl = (url) => Promise.resolve(url.includes("source=linkedin") ? LINKEDIN : MESSENGER);

test("compose: changing From to another chat account swaps the names, both ways", async () => {
  const page = editor(byUrl);
  await page.pick("fb");
  assert.equal(page.target().thread_id, "messenger:9");
  await page.pick("li");
  assert.equal(page.target().thread_id, "linkedin:2-abc");
  await page.pick("fb");
  assert.equal(page.target().thread_id, "messenger:9");
  assert.deepEqual(page.list.names, ["Ned Porter"]);
});

test("compose: a slow answer for the account just left never replaces the current one's names", async () => {
  const waiting = {};
  const page = editor((url) => new Promise((resolve) => { waiting[url.includes("linkedin") ? "li" : "fb"] = resolve; }));
  const first = page.pick("fb");
  const second = page.pick("li");
  waiting.li(LINKEDIN);
  await settle();
  waiting.fb(MESSENGER);
  await Promise.all([first, second]);
  assert.equal(page.target().thread_id, "linkedin:2-abc");
});

test("compose: a failed lookup leaves no names behind, and closing mid-lookup is quiet", async () => {
  let down = false;
  const page = editor((url) => (down ? Promise.reject(new Error("down")) : byUrl(url)));
  await page.pick("fb");
  down = true;
  const done = page.pick("li");
  page.close();
  await done;
  assert.deepEqual(page.target(), {});
  assert.match(page.toasts[0], /Couldn't load who you can message/);
});

test("compose (LinkedIn): the names are read again at Send, so a second person of that name stops it", async () => {
  let two = false;
  const page = editor(() => Promise.resolve({ recipients: [{ name: "Ned Porter", thread_id: two ? "" : "linkedin:2-abc" }] }));
  const patched = [];
  Object.assign(page.page, {
    editorTo: { value: "Ned Porter" }, editorSend: {}, bentoSourceCanSend: () => true,
    bentoLinkedinComposeTarget: linkedinComposeTarget,
    postJSON2: (method, url, body) => { patched.push(body.thread_id); return Promise.reject(new Error("far enough")); },
  });
  await page.pick("li");
  await vm.runInContext("sendEditor()", page.page);
  assert.deepEqual(patched, ["linkedin:2-abc"]);
  two = true;
  await vm.runInContext("sendEditor()", page.page);
  assert.equal(patched.length, 1);
  assert.match(page.toasts.pop(), /More than one LinkedIn conversation/);
});

/** The editor with ``draft`` open and its real fields. ``answer(method, url, body)`` is the server's word on each
 * post, or throws; ``fresh`` is the draft it holds by now. */
function openDraft(draft, answer, fresh = draft) {
  const { page, toasts } = editor((url) => { assert.equal(url, "/api/drafts/" + draft.id); return Promise.resolve(fresh); });
  const label = { textContent: "Send" };
  const field = () => ({ value: "", closest: () => ({}), setAttribute: () => null, removeAttribute: () => null });
  const posts = [];
  const post = async (method, url, body) => { posts.push([method, url, body]); return answer(method, url, body); };
  const log = { posts, toasts, label, closed: 0, status: () => page.editorStatus.textContent };
  Object.assign(page, {
    editorTo: field(), editorCc: field(), editorSubject: field(), editorBody: field(), editorStatus: {}, draft,
    editorSend: { querySelector: () => label }, EDITOR_TITLES: {}, watchSend: () => null,
    bentoSourceCanSend: () => true, bentoIsChatSource: () => false,
    postJSON: (url, body) => post("POST", url, body), postJSON2: post,
    closed: () => { log.closed += 1; },
  });
  page.document.getElementById = () => ({});
  vm.runInContext("fillEditorFields = fillForReal; closeEditor = closed; currentDraft = draft; editorFrom.value = draft.account; fillEditorFields(draft);", page);
  return Object.assign(log, { send: () => vm.runInContext("sendEditor()", page), save: () => vm.runInContext("saveEditor()", page),
    retry: (confirmed) => { page.confirmed = confirmed; return vm.runInContext("retryChatDraft(draft.id, confirmed)", page); } });
}

const MAIL = { id: 5, kind: "reply", source: "gmail", account: "a@example.com", to: "b@example.com", body: "words", maybe_sent: false };
const UNSURE = { ...MAIL, maybe_sent: true };
const refuse409 = () => { throw new Error("HTTP 409"); };
/** A server that holds ``draft``: it saves, hands out a token and queues. */
const holding = (draft) => (method, url) => (method === "PATCH" ? draft : url.endsWith("/arm") ? { token: "t" } : {});
const armedWith = (page) => page.posts.filter(([, url]) => url.endsWith("/arm")).map(([, , body]) => ({ ...body }));
const sends = (page) => page.posts.filter(([, url]) => url.endsWith("/send")).length;

test("editor: a message that may have gone out says so on opening, and its button says it may arrive twice (a2828)", async () => {
  const unsure = openDraft(UNSURE, holding(UNSURE));
  assert.match(unsure.status(), /may already have been sent/);
  assert.equal(unsure.label.textContent, "Send again (may arrive twice)");
  await unsure.save(); // editing the words doesn't make it safe
  assert.equal(unsure.label.textContent, "Send again (may arrive twice)");
  const plain = openDraft(MAIL, holding(MAIL));
  assert.equal(plain.status(), "");
  assert.equal(plain.label.textContent, "Send");
});

test("editor: pressing the button that warned is his word to send again; a plain Send never claims it (a2828)", async () => {
  const unsure = openDraft(UNSURE, holding(UNSURE));
  await unsure.send();
  assert.deepEqual([armedWith(unsure), sends(unsure), unsure.closed], [[{ confirm_resend: true }], 1, 1]);
  const plain = openDraft(MAIL, holding(MAIL));
  await plain.send();
  assert.deepEqual([armedWith(plain), sends(plain), plain.closed], [[{}], 1, 1]);
});

test("editor: a draft that turned doubtful while open is not sent by a button that still said Send (a2828)", async () => {
  // The save on the way to sending is what brings the news: he pressed Send before anything warned him.
  const page = openDraft(MAIL, (method, url) => (method === "PATCH" ? UNSURE : url.endsWith("/arm") ? refuse409() : {}), UNSURE);
  await page.send();
  assert.deepEqual([armedWith(page), sends(page), page.closed], [[{}], 0, 0]);
  assert.match(page.toasts.pop(), /may already have been sent/);
  assert.match(page.status(), /may already have been sent/);
  assert.equal(page.label.textContent, "Send again (may arrive twice)");
});

test("editor: a save refused because the message is on its way sends nothing more (a2828)", async () => {
  const page = openDraft(MAIL, refuse409);
  await page.send();
  assert.deepEqual([armedWith(page), sends(page), page.closed], [[], 0, 0]);
  assert.match(page.status(), /Already sending/);
});

test("chat bubble: Retry carries his word to send again only when its button warned (a2828)", async () => {
  for (const [confirmed, body] of [[true, { confirm_resend: true }], [false, {}]]) {
    const page = openDraft(MAIL, holding(MAIL));
    await page.retry(confirmed);
    assert.deepEqual([armedWith(page), sends(page)], [[body], 1]);
  }
  const refused = openDraft(MAIL, refuse409);
  await assert.rejects(refused.retry(false), /HTTP 409/);
  assert.equal(sends(refused), 0);
});
