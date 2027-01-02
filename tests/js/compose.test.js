// The compose editor's To-picker (web/static/app-compose.js), run in a stub page. A name in the picker decides
// which conversation a message goes into, so the names must always belong to the account it is sent from.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { capability, pickerTarget, peopleIn, isChatSource, sendLabel, isNewChat, _setSources } = require("../../web/static/app.js");

const SOURCE = fs.readFileSync(path.join(__dirname, "../../web/static/app-compose.js"), "utf8");
const settle = () => new Promise((resolve) => setImmediate(resolve));

// The source declarations the compose code reads (GET /api/sources): requires_picker drives the To-picker,
// picker_new_from_search allows a typed new name (Messenger), new_message gates the From-ladder. "readonly" is
// a synthetic source with no way to originate, to exercise the greyed-From branch (spec 003 §4.3, S10/D3).
// The five real sources come from the generated mirror (one source of truth, kept current by
// tests/test_source_fixtures.py); "readonly" is a synthetic source with no way to originate, kept here as a
// local literal to exercise the greyed-From branch (spec 003 §4.3, S10/D3).
const FIXTURE = {
  ...require("./sources.api.json"),
  readonly: { id: "readonly", label: "Read-only", requires_picker: false, picker_new_from_search: false, capabilities: { new_message: "n/a", reply: "n/a" }, reasons: { new_message: "this source can't start a message" } },
};
_setSources(FIXTURE);
const pageGlobals = { BENTO_SOURCES: FIXTURE, bentoCapability: capability, bentoPickerTarget: pickerTarget, bentoPeopleIn: peopleIn, bentoIsChatSource: isChatSource,
  bentoSendLabel: sendLabel, bentoIsNewChat: isNewChat };

/** The editor with a new message open; `ask(url)` answers each GET, `pick(kind)` changes From. */
function editor(ask) {
  const list = { textContent: "", names: [], appendChild(opt) { this.names.push(opt.value); this.labels = (this.labels || []).concat(opt.label || ''); } };
  Object.defineProperty(list, "textContent", { set() { this.names = []; } });
  const toasts = [];
  const page = vm.createContext(Object.assign({
    showToast: (text) => toasts.push(text),
    bodiesHere: () => Promise.resolve(), // no message's text is on its way
    console: { warn: () => null }, setTimeout: () => 0, clearTimeout: () => null, getJSON: ask,
    editorFrom: { value: "" },
    document: { getElementById: (id) => (id === "editor-to-list" ? list : null), createElement: () => ({}) },
  }, pageGlobals));
  vm.runInContext(SOURCE, page);
  vm.runInContext(`const fillForReal = fillEditorFields; const paintForReal = paintEditorMode; fillEditorFields = paintEditorMode = scheduleEditorSave = function () {}; currentDraft = { id: 1, kind: "compose" };
    accountKindByAddress = { fb: "messenger", li: "linkedin", sl: "slack", mail: "gmail" };`, page);
  return {
    page,
    list,
    toasts,
    pick(address) { page.editorFrom.value = address; return vm.runInContext("onEditorFromChange()", page); },
    target: () => ({ ...vm.runInContext("pickerRecipients", page)[0] }),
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

test("compose: the recipients lookup is scoped by the encoded source AND account of the chosen From (S10/D3)", async () => {
  // The picker names must belong to the account the message is sent from, so the GET must carry both the
  // source and the account -- a missing or wrong account would load another account's conversations.
  const urls = [];
  const page = editor((url) => { urls.push(url); return byUrl(url); });
  await page.pick("fb"); // the Messenger account "fb"
  assert.ok(urls.includes("/api/recipients?source=messenger&account=fb"), "scoped to Messenger/fb: " + urls.join(" | "));
  await page.pick("li"); // the LinkedIn account "li"
  assert.ok(urls.includes("/api/recipients?source=linkedin&account=li"), "re-scoped to LinkedIn/li on From change: " + urls.join(" | "));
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
    editorTo: { value: "Ned Porter" }, editorSend: {},
    postJSON2: (method, url, body) => { patched.push(body.thread_id); return Promise.reject(new Error("far enough")); },
  });
  await page.pick("li");
  await vm.runInContext("sendEditor()", page.page);
  assert.deepEqual(patched, ["linkedin:2-abc"]);
  two = true;
  await vm.runInContext("sendEditor()", page.page);
  assert.equal(patched.length, 1); // a strict (not search) picker refuses the now-ambiguous name
  assert.match(page.toasts.pop(), /More than one conversation/);
});

test("compose (LinkedIn): a new name never sends as typed, only the person picked, and only while To names them (a2869)", async () => {
  const page = editor(() => Promise.resolve({ recipients: [] }));
  const patched = [];
  Object.assign(page.page, {
    editorTo: { value: "Dee Dunn" }, editorSend: {},
    postJSON2: (method, url, body) => { patched.push(body.thread_id); return Promise.reject(new Error("far enough")); },
  });
  const sendIt = () => vm.runInContext("sendEditor()", page.page);
  await page.pick("li");
  await sendIt();
  assert.deepEqual(patched, []);
  assert.match(page.toasts.pop(), /Find this person below and pick them/);
  vm.runInContext('pickedPeople = [{ name: "Dee Dunn", thread_id: "linkedin:new:ACoAdee" }]', page.page);
  await sendIt();
  assert.deepEqual(patched, ["linkedin:new:ACoAdee"]);
  page.page.editorTo.value = "Dee Dunning";
  await sendIt();
  assert.equal(patched.length, 1);
});

test("compose (LinkedIn): the people found are listed with their headline, and picking one addresses the message (a2869)", async () => {
  const people = [{ name: "Dee Dunn", headline: "Baker", connected: true, thread_id: "linkedin:new:ACoAdee" },
    { name: "Dee Dunn", headline: "Surgeon", connected: false, thread_id: "linkedin:new:ACoAother" }];
  let asks = 0;
  const page = editor((url) => Promise.resolve(url.startsWith("/api/people") ? { done: ++asks > 1, people: asks > 1 ? people : [], error: "" } : { recipients: [] }));
  const el = () => ({ textContent: "", kids: [], disabled: false, on: {}, appendChild(k) { this.kids.push(k); }, addEventListener(t, fn) { this.on[t] = fn; } });
  const parts = { "editor-people-note": el(), "editor-people-list": el(), "editor-people-find": el() };
  const list = page.page.document.getElementById("editor-to-list");
  const posted = [];
  Object.assign(page.page, { editorTo: { value: " Dee Dunn " }, editorSend: { querySelector: () => null }, setTimeout: (fn) => setImmediate(fn),
    postJSON: async (url, body) => { posted.push([url, { ...body }]); return {}; } });
  Object.assign(page.page.document, { getElementById: (id) => (id === "editor-to-list" ? list : parts[id] || null), createElement: el });
  await page.pick("li");
  await vm.runInContext("findPeople()", page.page);
  assert.deepEqual(posted, [["/api/people", { account: "li", name: "Dee Dunn" }]]);
  const buttons = parts["editor-people-list"].kids.map((li) => li.kids[0]);
  assert.deepEqual(buttons.map((b) => [b.textContent, b.kids[0].textContent, b.disabled]),
    [["Dee Dunn", "Baker", false], ["Dee Dunn", "Not a connection, so you can't message them. Surgeon", true]]);
  buttons[0].on.click();
  assert.equal(page.page.editorTo.value, "Dee Dunn");
  assert.equal(vm.runInContext("pickedPeople[0].thread_id", page.page), "linkedin:new:ACoAdee");
  vm.runInContext("updatePickerSendState()", page.page); // what the autosave does, stubbed here
  assert.equal(page.page.editorSend.disabled, false);
});

/** A new message, LinkedIn's unless ``from`` says, whose people search finds ``directory[name]``; ``find(i)`` presses Find
 * and picks the i-th. */
async function linkedinTo(directory, known = [], from = "li") {
  const searched = [];
  const page = editor((url) => Promise.resolve(url.startsWith("/api/people")
    ? { done: true, people: directory[new URL(url, "http://x").searchParams.get("name")] || [], error: "" } : { recipients: known }));
  const el = () => ({ textContent: "", kids: [], disabled: false, on: {}, appendChild(k) { this.kids.push(k); }, addEventListener(t, fn) { this.on[t] = fn; } });
  const parts = { "editor-people-note": el(), "editor-people-list": el(), "editor-people-find": el(), "editor-to-why": el() };
  const list = page.page.document.getElementById("editor-to-list");
  const patched = [];
  Object.assign(page.page, { editorTo: { value: "" }, editorSend: { querySelector: () => null }, setTimeout: (fn) => setImmediate(fn),
    postJSON: async (url, body) => { searched.push(body.name); return {}; },
    postJSON2: (method, url, body) => { patched.push(body.thread_id); return Promise.reject(new Error("far enough")); } });
  Object.assign(page.page.document, { getElementById: (id) => (id === "editor-to-list" ? list : parts[id] || null), createElement: el });
  await page.pick(from);
  const look = () => vm.runInContext("updatePickerSendState()", page.page); // what the autosave does, stubbed here
  return { page: page.page, searched, patched, note: parts["editor-people-note"],
    to: () => page.page.editorTo.value,
    type: (to) => { page.page.editorTo.value = to; look(); },
    off: () => (page.page.editorSend.disabled ? parts["editor-to-why"].textContent : ""),
    find: async (i) => {
      parts["editor-people-list"].kids = [];
      await vm.runInContext("findPeople()", page.page);
      parts["editor-people-list"].kids[i].kids[0].on.click();
      look();
    },
    send: () => vm.runInContext("sendEditor()", page.page) };
}
const found = (name, id) => ({ name, headline: "", connected: true, thread_id: "linkedin:new:" + id });

test("compose (LinkedIn): two people picked are sent one message together, each by their own id (a2937)", async () => {
  const li = await linkedinTo({ "Dee Dunn": [found("Dee Dunn", "ACoAdee")], bob: [found("Bob Baker", "ACoAbob")] });
  li.type("Dee Dunn, bob");
  assert.equal(li.off(), "Find Dee Dunn below and pick them.");
  await li.find(0);
  assert.equal(li.off(), "Find bob below and pick them.");
  await li.send();
  assert.deepEqual(li.patched, []); // never to one of the two
  await li.find(0);
  assert.deepEqual([li.searched, li.to(), li.off(), li.note.textContent], [["Dee Dunn", "bob"], "Dee Dunn, Bob Baker", "", "Group: Dee Dunn, Bob Baker"]);
  await li.send();
  assert.deepEqual(li.patched, ["linkedin:new:ACoAdee,ACoAbob"]);
  li.type("Bob Baker"); // one taken out again
  await li.send();
  assert.equal(li.patched.pop(), "linkedin:new:ACoAbob");
});

test("compose (LinkedIn): a third name nobody picked, or one of two namesakes taken out, holds the send (a2937)", async () => {
  const li = await linkedinTo({ "Dee Dunn": [found("Dee Dunn", "ACoAdee"), found("Dee Dunn", "ACoAother")] });
  li.type("Dee Dunn, Dee Dunn");
  await li.find(0);
  await li.find(1);
  assert.equal(li.off(), "");
  li.type("Dee Dunn, Dee Dunn, Kim");
  assert.equal(li.off(), "Find Kim below and pick them.");
  li.type("Dee Dunn"); // which of them is left?
  assert.match(li.off(), /Find this person below/);
  await li.find(1);
  await li.send();
  assert.deepEqual(li.patched, ["linkedin:new:ACoAother"]);
});

test("compose (LinkedIn): a comma inside a name, the same person twice, and a second thought (a2937)", async () => {
  const li = await linkedinTo({ "Dee Dunn": [found("Dee Dunn, MBA", "ACoAdee")], "Dee Dunn, MBA": [found("Dee Dunn", "ACoAother")],
    Bob: [found("Bob Baker", "ACoAbob")] }, [{ name: "Ann Archer, Cat Cole", thread_id: "linkedin:2-grp==" }]);
  li.type("Dee Dunn, MBA");
  await li.find(0);
  assert.deepEqual([li.to(), li.off()], ["Dee Dunn, MBA", ""]);
  li.type("Dee Dunn, MBA, Dee Dunn");
  await li.find(0);
  assert.equal(li.to(), "Dee Dunn, MBA"); // still once
  await li.find(0); // looked up again, and someone else picked
  li.type("Dee Dunn, Bob");
  await li.find(0);
  await li.send();
  li.type("Ann Archer, Cat Cole"); // a group Bento already knows, by its own name
  await li.send();
  assert.deepEqual(li.patched, ["linkedin:new:ACoAother,ACoAbob", "linkedin:2-grp=="]);
});

test("compose (LinkedIn): a group draft opened again keeps its people, unless it can't tell whose id is whose (a2937)", async () => {
  const li = await linkedinTo({});
  const reopened = (to, ids = "ACoAdee,ACoAbob") => {
    li.page.reopened = { kind: "compose", source: "linkedin", to, thread_id: "linkedin:new:" + ids };
    vm.runInContext("resetPeople(reopened, BENTO_SOURCES.linkedin)", li.page);
    li.type(to);
    return li.off();
  };
  assert.equal(reopened("Dee Dunn, Bob Baker"), "");
  await li.send();
  assert.deepEqual(li.patched, ["linkedin:new:ACoAdee,ACoAbob"]);
  assert.match(reopened("Dee Dunn, MBA, Bob Baker"), /^Find Dee Dunn below/);
  assert.equal(reopened(" Dee Dunn, MBA ", "ACoAdee"), ""); // to one person there is nothing to tell apart
});

test("compose (Messenger): a typed new name sends an empty thread_id for the service's own search (S10/D3)", async () => {
  // Messenger has picker_new_from_search: a name with no known conversation is not refused -- the send goes out
  // with an empty thread_id and the extension runs Messenger's own New-message search.
  const page = editor(() => Promise.resolve({ recipients: [{ name: "Ned Porter", thread_id: "messenger:9" }] }));
  const patched = [];
  Object.assign(page.page, {
    editorTo: { value: "Someone New" }, editorSend: {},
    postJSON2: (method, url, body) => { patched.push(body.thread_id); return Promise.reject(new Error("far enough")); },
  });
  await page.pick("fb");
  await vm.runInContext("sendEditor()", page.page);
  assert.deepEqual(patched, [""]); // unknown name on a search picker -> empty thread_id, no refusal
  page.page.editorTo.value = "Ned Porter";
  await vm.runInContext("sendEditor()", page.page);
  assert.deepEqual(patched, ["", "messenger:9"]); // a known name still resolves to its conversation
});

test("compose (Slack): a strict picker keeps Send disabled until the To resolves to one conversation (S10/D3)", async () => {
  // The real fillEditorFields + updatePickerSendState decide Send-disabled from the picked recipient.
  const page = editor(() => Promise.resolve({ recipients: [{ name: "Ned Porter", thread_id: "slack:C9" }] }));
  const send = { disabled: false, title: "", querySelector: () => ({ textContent: "" }) };
  const field = () => ({ value: "", closest: () => ({}), setAttribute: () => null, removeAttribute: () => null });
  Object.assign(page.page, {
    editorTo: Object.assign(field(), { value: "" }), editorCc: field(), editorSubject: field(), editorBody: field(),
    editorStatus: {}, editorSend: send, EDITOR_TITLES: {},
  });
  page.page.document.getElementById = (id) => (id === "editor-to-list" ? page.list : { textContent: "", querySelector: () => ({}) });
  vm.runInContext("fillEditorFields = fillForReal; paintEditorMode = paintForReal; editorFrom.value = 'slk'; accountKindByAddress.slk = 'slack';", page.page);
  await page.pick("slk"); // loads the Slack recipients and fills the fields
  vm.runInContext("fillEditorFields(currentDraft);", page.page);
  assert.equal(send.disabled, true, "no recipient picked yet -> Send disabled");
  page.page.editorTo.value = "Ned Porter";
  vm.runInContext("updatePickerSendState();", page.page);
  assert.equal(send.disabled, false, "exactly one known conversation -> Send enabled");
  page.page.editorTo.value = "Nobody";
  vm.runInContext("updatePickerSendState();", page.page);
  assert.equal(send.disabled, true, "an unknown name on a strict picker -> Send stays disabled");
});

/** The real editor on a new text, with ``names`` as the known conversations; ``type(to)`` types in To. */
async function texting(names, numbers) {
  const page = editor(() => Promise.resolve({ recipients: names, numbers }));
  const label = { textContent: "" };
  const send = { disabled: false, title: "", querySelector: () => label };
  const why = { textContent: "", hidden: true };
  const field = () => ({ value: "", closest: () => ({}), setAttribute: () => null, removeAttribute: () => null });
  const patched = [];
  Object.assign(page.page, {
    editorTo: field(), editorCc: field(), editorSubject: field(), editorBody: field(), editorStatus: {}, editorSend: send,
    postJSON2: (method, url, body) => { patched.push(body.thread_id); return Promise.reject(new Error("far enough")); },
  });
  page.page.document.getElementById = (id) => ({ "editor-to-list": page.list, "editor-to-why": why }[id] || { textContent: "", querySelector: () => ({}) });
  vm.runInContext("fillEditorFields = fillForReal; paintEditorMode = paintForReal; accountKindByAddress.txt = 'messages'; accountKindByAddress.slk = 'slack';", page.page);
  await page.pick("txt");
  return { page, send, label, why, patched,
    type: (to) => { page.page.editorTo.value = to; vm.runInContext("updatePickerSendState()", page.page); },
    press: () => vm.runInContext("sendEditor()", page.page) };
}

test("compose (Google Messages): a typed phone number can be sent to, and the button names who and says when it is new (a2911)", async () => {
  const text = await texting([{ name: "Kim Lee", thread_id: "messages:k" }, { name: "(330) 555-0199", thread_id: "messages:n" }]);
  const cases = [
    ["+1 330 555 0123", "Send to +1 330 555 0123 (new conversation if there isn't one)", "messages:new:13305550123"],
    ["330.555.0199", "Send to 330.555.0199", "messages:n"], // the one Bento knows under that number, written another way
    ["Kim Lee", "Send to Kim Lee", "messages:k"],
  ];
  for (const [to, label, thread] of cases) {
    text.type(to);
    assert.deepEqual([text.send.disabled, text.label.textContent, text.why.hidden], [false, label, true]);
    await text.press();
    assert.equal(text.patched.pop(), thread);
  }
  text.page.page.currentDraft = null;
  vm.runInContext("setEditorSendLabel({ maybe_sent: true })", text.page.page);
  assert.equal(text.label.textContent, "Send again to Kim Lee (may arrive twice)");
});

test("compose: why Send is off is written out under To, for every source that picks its recipient (a2911)", async () => {
  const text = await texting([{ name: "Kim Lee", thread_id: "messages:k" }, { name: "(330) 555-0199", thread_id: "" }]);
  for (const [to, why] of [["", /Type who/], ["Somebody", /or type a full phone number/], ["24273", /isn't a full phone number/],
    ["555-0123", /isn't a full phone number/], ["330 555 0199", /More than one conversation has that number/]]) {
    text.type(to);
    assert.deepEqual([text.send.disabled, text.why.hidden, text.label.textContent], [true, false, "Send"], to);
    assert.match(text.why.textContent, why);
    await text.press();
    assert.deepEqual(text.patched, []);
  }
  await text.page.pick("slk");
  text.type("330 555 0123"); // Slack takes no numbers
  assert.deepEqual([text.send.disabled, text.why.hidden], [true, false]);
  await text.page.pick("mail"); // and plain mail says nothing there, nor keeps a name on the button
  assert.deepEqual([text.send.disabled, text.why.hidden, text.label.textContent], [false, true, "Send"]);
});

test("a failed text to a new number opens in the editor again; one in a conversation opens there (a2911)", async () => {
  const page = editor(byUrl);
  const opened = [];
  let draft;
  Object.assign(page.page, { openThread: (id) => opened.push(id), getJSON: () => Promise.resolve(draft), noteEditor: () => opened.push("editor"), takeBackUnsent: () => false });
  vm.runInContext("openEditorWith = async function () { noteEditor(); }", page.page);
  for (draft of [{ source: "messages", thread_id: "messages:k" }, { source: "messages", thread_id: "messages:new:13305550123" }]) {
    await vm.runInContext("openDraftById(1)", page.page);
  }
  assert.deepEqual(opened, ["messages:k", "editor"]);
});

test("compose From-ladder: offers every source that can originate, greys one that can't with its reason (S10/D3)", async () => {
  const options = [];
  const page = vm.createContext(Object.assign({
    showToast: () => null, bodiesHere: () => Promise.resolve(), console: { warn: () => null },
    getJSON: () => Promise.resolve({ accounts: [
      { address: "me@example.com", kind: "gmail", enabled: true },
      { address: "slack", kind: "slack", enabled: true },
      { address: "messages", kind: "messages", enabled: true },
      { address: "ro", kind: "readonly", enabled: true },
    ] }),
    editorFrom: { textContent: "", appendChild: (o) => options.push(o) },
    document: { createElement: () => ({ value: "", textContent: "", disabled: false, selected: false }) },
  }, pageGlobals));
  vm.runInContext(SOURCE, page);
  await vm.runInContext("populateEditorFrom('me@example.com')", page);
  const byKind = {};
  options.forEach((o) => { byKind[o.value] = o; });
  // Gmail (new_message native) and the picker sources (Slack, Google Messages) are all offered, not greyed.
  for (const addr of ["me@example.com", "slack", "messages"]) assert.equal(byKind[addr].disabled, false, addr);
  // A source that can neither take a new message nor pick an existing conversation is greyed with its reason.
  assert.equal(byKind.ro.disabled, true);
  assert.match(byKind.ro.textContent, /this source can't start a message/);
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
  vm.runInContext("fillEditorFields = fillForReal; paintEditorMode = paintForReal; closeEditor = closed; currentDraft = draft; editorFrom.value = draft.account; fillEditorFields(draft);", page);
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

test("compose: what is typed while another account's names load is kept (a2922)", async () => {
  let answer;
  const page = editor(() => new Promise((resolve) => { answer = resolve; }));
  const field = () => ({ value: "", closest: () => ({}), setAttribute: () => null, removeAttribute: () => null });
  Object.assign(page.page, { editorTo: field(), editorCc: field(), editorSubject: field(), editorBody: field(), editorStatus: {},
    editorSend: { querySelector: () => ({}) } });
  page.page.document.getElementById = (id) => (id === "editor-to-list" ? page.list : { textContent: "" });
  vm.runInContext("fillEditorFields = fillForReal; paintEditorMode = paintForReal;", page.page);
  const picked = page.pick("fb");
  page.page.editorTo.value = "Ned Porter";
  page.page.editorBody.value = "on my way";
  answer(MESSENGER);
  await picked;
  assert.deepEqual([page.page.editorTo.value, page.page.editorBody.value], ["Ned Porter", "on my way"]);
  assert.equal(page.page.editorTo.placeholder, "Who to message"); // and it did become a Messenger message
});

test("compose: Send looks the name up in the account now in From, saved yet or not (a2922)", async () => {
  const urls = [];
  const page = editor((url) => { urls.push(url); return byUrl(url); });
  Object.assign(page.page, { editorTo: { value: "Ned Porter" }, editorSend: {}, postJSON2: () => Promise.reject(new Error("far enough")) });
  vm.runInContext("currentDraft.account = 'mail'", page.page);
  await page.pick("li");
  await vm.runInContext("sendEditor()", page.page);
  assert.match(urls.pop(), /source=linkedin&account=li$/);
});

test("editor: a send the server refuses says why, in the server's words (a2922)", async () => {
  const refusing = (reason) => (method, url) => {
    if (url.endsWith("/send")) throw Object.assign(new Error("HTTP 403"), { reason });
    return holding(MAIL)(method, url);
  };
  const told = openDraft(MAIL, refusing("pick a conversation Bento already knows"));
  await told.send();
  assert.deepEqual([told.toasts, told.closed], [["Not sent: pick a conversation Bento already knows."], 0]);
  const untold = openDraft(MAIL, refusing(""));
  await untold.send();
  assert.deepEqual(untold.toasts, ["Couldn't queue that send."]);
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

test("compose (Slack): a member he never wrote to is found, picked and written to by their own id (a2941)", async () => {
  const member = (name, id) => ({ ...found(name, id), thread_id: "slack:new:" + id });
  const known = [{ name: "Ned Porter", thread_id: "slack:D0NED" }, { name: "Ann Archer, Cat Cole", thread_id: "slack:C0GRP" }];
  const slack = await linkedinTo({ Dee: [member("Dee Dunn", "U0OTHER"), member("Dee Dunn", "U0DEE")], Bob: [member("Bob Baker", "U0BOB")] }, known, "sl");
  slack.type("Dee");
  assert.equal(slack.off(), "Find this person below and pick them."); // a typed name alone never sends
  await slack.find(1);
  assert.deepEqual([slack.to(), slack.off()], ["Dee Dunn", ""]);
  await slack.send();
  assert.deepEqual(slack.patched, ["slack:new:U0DEE"]);
  slack.type("Dee Dunn, Bob"); // Slack takes one new person at a time
  assert.match(slack.off(), /one person at a time/);
  await slack.find(0);
  assert.match(slack.off(), /one person at a time/);
  await slack.send();
  assert.equal(slack.patched.length, 1);
  for (const { name } of known) { slack.type(name); await slack.send(); } // what he already has works as before
  assert.deepEqual(slack.patched.slice(1), ["slack:D0NED", "slack:C0GRP"]);
});

test("compose (Google Messages): a number Bento has texted is not called new, and still goes by number (a3023)", async () => {
  const text = await texting([{ name: "Kim Lee", thread_id: "messages:k" }], ["+13305550123"]);
  text.type("(330) 555-0123");
  assert.equal(text.label.textContent, "Send to (330) 555-0123");
  await text.press();
  // Google Messages finds the conversation by its number, which Bento can't check against a contact's name.
  assert.equal(text.patched.pop(), "messages:new:13305550123");
  text.type("330 555 0199"); // may be Kim's, for all Bento can tell
  assert.equal(text.label.textContent, "Send to 330 555 0199 (new conversation if there isn't one)");
});

test("compose (Google Messages): his own name or \"me\" finds his conversation with himself (a3023)", async () => {
  const himself = { name: "Scott McCarty (you)", thread_id: "messages:s", aliases: ["me", "Scott McCarty"] };
  const text = await texting([himself, { name: "Kim Lee", thread_id: "messages:k" }]);
  assert.deepEqual(text.page.list.labels, ["Scott McCarty (you), me", ""]);
  for (const to of ["Scott McCarty (you)", "scott mccarty", "Me"]) {
    text.type(to);
    assert.deepEqual([text.send.disabled, text.label.textContent], [false, "Send to " + to]);
    await text.press();
    assert.equal(text.patched.pop(), "messages:s");
  }
  // A contact who really has that name is who it means.
  const namesake = await texting([himself, { name: "Scott McCarty", thread_id: "messages:other" }]);
  namesake.type("Scott McCarty");
  await namesake.press();
  assert.equal(namesake.patched.pop(), "messages:other");
});
