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
  vm.runInContext(`fillEditorFields = scheduleEditorSave = function () {}; currentDraft = { id: 1, kind: "compose" };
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
