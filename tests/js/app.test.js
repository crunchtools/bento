// Unit tests for the web app's pure source/kind helpers (web/static/app.js). The file's DOM IIFE
// bails under node, so requiring it yields only the module-scope helpers -- the single predicate that
// decides "chat, not mail" and the account-kind label. The rest of the web UI (reply boxes, view
// modes, rendering) is exercised by the Playwright flow harness in tests/browser.
const { test } = require("node:test");
const assert = require("node:assert/strict");

const { isChatSource, sourceCanSend, controlReason, accountKindLabel, selfInitial, avatarTextColor } = require("../../web/static/app.js");

test("isChatSource: Slack, Messages and Messenger are chat; Gmail and the unknown are not", () => {
  assert.equal(isChatSource("slack"), true);
  assert.equal(isChatSource("messages"), true);
  assert.equal(isChatSource("messenger"), true);
  assert.equal(isChatSource("gmail"), false);
  assert.equal(isChatSource(""), false);
  assert.equal(isChatSource(undefined), false);
  assert.equal(isChatSource("Slack"), false); // exact token only
});

test("sourceCanSend: Gmail and Slack can send; Messages and Messenger are read-only", () => {
  assert.equal(sourceCanSend("gmail"), true);
  assert.equal(sourceCanSend("slack"), true); // Slack posts a reply into the thread
  assert.equal(sourceCanSend("messages"), false); // texts are read-only in Bento
  assert.equal(sourceCanSend("messenger"), false); // Messenger is a read-only mirror too
});

test("accountKindLabel: each known kind has its own label, unknown falls back to Gmail", () => {
  assert.equal(accountKindLabel("slack"), "Slack");
  assert.equal(accountKindLabel("messages"), "Messages");
  assert.equal(accountKindLabel("messenger"), "Messenger");
  assert.equal(accountKindLabel("gmail"), "Gmail");
  assert.equal(accountKindLabel(""), "Gmail");
  assert.equal(accountKindLabel(undefined), "Gmail");
});

test("selfInitial: name source uses the sent-Gmail identity name (Sam Rivera -> S)", () => {
  // The name/address are the identity from sent Gmail (server-resolved), not an account label.
  assert.equal(selfInitial("name", "", "Sam Rivera", "sam.rivera@example.com"), "S");
  assert.equal(selfInitial(undefined, "", "Sam Rivera", "sam.rivera@example.com"), "S"); // name is the default
  assert.equal(selfInitial("name", "", "  @sam ", ""), "S"); // leading non-alphanumerics stripped, cased
});

test("selfInitial: username source uses the address local part, not the identity name", () => {
  assert.equal(selfInitial("username", "", "Sam Rivera", "sam.rivera@example.com"), "S");
  assert.equal(selfInitial("username", "", "Sam Rivera", "quinn.lee@example.com"), "Q"); // username != name
  assert.equal(selfInitial("username", "", "", "handle"), "H"); // no @ -> the whole string
});

test("selfInitial: manual source uses the typed letter, uppercased; blank falls back to the name", () => {
  assert.equal(selfInitial("manual", "b", "Sam Rivera", "sam.rivera@example.com"), "B");
  assert.equal(selfInitial("manual", "  z ", "Sam Rivera", "sam.rivera@example.com"), "Z");
  assert.equal(selfInitial("manual", "", "Sam Rivera", "sam.rivera@example.com"), "S"); // blank -> name
});

test("selfInitial: name falls back to the username when there is no identity name", () => {
  assert.equal(selfInitial("name", "", "", "sam.rivera@example.com"), "S");
  assert.equal(selfInitial("name", "", "", ""), "?"); // nothing usable
});

test("avatarTextColor: a light background gets dark text, a dark one white", () => {
  assert.equal(avatarTextColor("#ffffff"), "#1f1f1f"); // Messenger white: the old blank disc is now readable
  assert.equal(avatarTextColor("#f0ab00"), "#1f1f1f"); // a light amber account colour
  assert.equal(avatarTextColor("#0066cc"), "#fff"); // a saturated blue
  assert.equal(avatarTextColor("#000000"), "#fff");
});

test("avatarTextColor: a non-hex background falls back to white", () => {
  assert.equal(avatarTextColor(""), "#fff");
  assert.equal(avatarTextColor("red"), "#fff");
  assert.equal(avatarTextColor(undefined), "#fff");
  assert.equal(avatarTextColor("#fff"), "#fff"); // 3-digit shorthand isn't accepted; safe default
});

// --- Capability-contract DOM tests for the thread view (web/static/app-thread.js, #10) ----------
// app-thread.js is a classic script that shares one global scope with the other app-*.js parts and
// builds real DOM; under node it exports its renderers behind the module guard. We give it a tiny
// fake DOM plus stubs for the few cross-file helpers the render path reaches for, wire the REAL
// source predicates, and assert on the node tree it returns -- the smallest seam that exercises the
// contract: no React affordance on email, and inert toolbar actions greyed with a reason.

function makeNode(tag) {
  const classes = new Set();
  return {
    tagName: String(tag).toLowerCase(), nodeType: 1, children: [], attrs: {},
    className: "", textContent: "", type: "", title: "", disabled: false, hidden: false,
    src: "", href: "", loading: "", alt: "", rel: "", target: "", srcdoc: "", style: {},
    get childNodes() { return this.children; },
    classList: {
      add() { for (const c of arguments) classes.add(c); },
      remove() { for (const c of arguments) classes.delete(c); },
      contains(c) { return classes.has(c); },
      toggle(c, force) { const on = force === undefined ? !classes.has(c) : !!force; if (on) classes.add(c); else classes.delete(c); return on; },
    },
    appendChild(c) { this.children.push(c); return c; },
    remove() {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    addEventListener() {},
  };
}
function walkNodes(node, out) {
  out = out || [];
  if (!node || !Array.isArray(node.children)) return out;
  for (const c of node.children) { out.push(c); walkNodes(c, out); }
  return out;
}
function allButtons(root) { return walkNodes(root).filter((n) => n.tagName === "button"); }
function buttonNamed(root, name) {
  return allButtons(root).find((b) => b.title === name || b.getAttribute("aria-label") === name);
}

// A minimal DOM and the cross-file collaborators the render path invokes. The source predicates are
// the REAL ones (so the gating is genuinely exercised); the rest are inert stubs -- they only build
// throwaway nodes we never assert on.
global.document = {
  createElement: makeNode,
  createElementNS: (_ns, tag) => makeNode(tag),
  createTextNode: (t) => ({ nodeType: 3, tagName: "#text", textContent: String(t) }),
  createDocumentFragment: () => makeNode("#fragment"),
  documentElement: makeNode("html"),
};
global.window = { print() {}, open() {}, addEventListener() {} };
global.el = function (tag, className, text) { const n = makeNode(tag); if (className) n.className = className; if (text != null) n.textContent = text; return n; };
global.svgIcon = function (name) { const n = makeNode("svg"); n.icon = name; return n; };
global.bentoIsChatSource = isChatSource;      // real predicate under test
global.bentoControlReason = controlReason;
global.bentoSourceCanSend = sourceCanSend;    // real predicate under test
global.bentoAvatarTextColor = avatarTextColor; // real
global.senderColor = () => "#336699";
global.isOwnMessage = () => false;
global.isArchivedView = () => false;
global.selfInitial = () => "S";
global.addAvatarPhoto = (av) => av;
global.labelChipRow = () => global.el("div");
global.formatDetailDate = () => "";
global.parseDate = () => null;
global.allThreads = [];
global.currentThread = { thread_id: "t1", source: "gmail", account: "", messages: [{ source: "gmail" }] };

const { renderMessageCard, messageToolbar, gmailThreadUrl } = require("../../web/static/app-thread.js");

test("thread card: the React button is hidden for a Gmail message (email has no reactions)", () => {
  const card = renderMessageCard({ source: "gmail", from_name: "Alice", from_address: "a@example.com" }, true, false);
  assert.equal(buttonNamed(card, "React"), undefined);
});

test("thread card (Slack): React is greyed with the reason; Reply is live", () => {
  const card = renderMessageCard({ source: "slack", from_name: "Bob" }, true, false);
  const react = buttonNamed(card, "React — Bento can't add Slack reactions yet; react in Slack");
  assert.ok(react, "the Slack card should say why it can't react");
  assert.equal(react.disabled, true);
  const reply = buttonNamed(card, "Reply");
  assert.ok(reply && !reply.disabled);
});

test("thread toolbar (Slack): Mark unread is greyed with its reason on a channel, live on a DM", () => {
  const unreadIn = (chip) => {
    global.currentThread = { thread_id: "slack:x", source: "slack", chip, messages: [{ source: "slack", chip }] };
    return messageToolbar();
  };
  const greyed = buttonNamed(unreadIn("#general"),
    "Mark unread — Slack only reports read state for DMs and group DMs, so Bento can't mark a channel unread");
  assert.ok(greyed && greyed.disabled);
  for (const chip of ["DM", "Group DM"]) {
    const live = buttonNamed(unreadIn(chip), "Mark unread");
    assert.ok(live && !live.disabled, chip);
  }
});

function nodesWithClass(root, cls) {
  return walkNodes(root).filter((n) => String(n.className || "").split(/\s+/).indexOf(cls) !== -1);
}

test("thread card: the email-style \"to …\" recipient line is hidden on a Messages (text) bubble", () => {
  global.currentThread = { thread_id: "messages:t1", source: "messages", account: "", messages: [{ source: "messages" }] };
  const card = renderMessageCard(
    { source: "messages", from_name: "Bob", recipients: { to: [{ name: "Scott", address: "+15551234567" }] } },
    true, false
  );
  assert.equal(nodesWithClass(card, "bento-msg__meta").length, 0, "Messages bubbles omit the meta/recipient button");
  assert.equal(nodesWithClass(card, "bento-msg__to").length, 0, "Messages bubbles omit the \"to …\" line");
});

test("thread card: Slack keeps the \"to …\" recipient line (the shared email-shaped presentation, a2769)", () => {
  // Only Google Messages drops the line; Slack and Gmail keep it, so Slack's "to <DM member>" stays.
  global.currentThread = { thread_id: "slack:t1", source: "slack", account: "", messages: [{ source: "slack" }] };
  const card = renderMessageCard(
    { source: "slack", from_name: "Bob", recipients: { to: [{ name: "Rhenshal", address: "U123" }] } },
    true, false
  );
  assert.equal(nodesWithClass(card, "bento-msg__to").length, 1, "Slack bubbles keep the \"to …\" line");
});

test("thread card: the email-style \"to …\" recipient line still renders on a Gmail bubble with a recipient", () => {
  global.currentThread = { thread_id: "gmail:t1", source: "gmail", account: "me@x.com", messages: [{ source: "gmail" }] };
  const card = renderMessageCard(
    { source: "gmail", from_name: "Alice", from_address: "a@example.com", recipients: { to: [{ name: "Scott", address: "scott@x.com" }] } },
    true, false
  );
  assert.equal(nodesWithClass(card, "bento-msg__meta").length, 1, "email bubbles keep the meta/recipient button");
  assert.equal(nodesWithClass(card, "bento-msg__to").length, 1, "email bubbles keep the \"to …\" line");
});

test("thread card (Gmail): each attached file is a named link that opens in a new tab", () => {
  const files = [{ name: "report.pdf", url: "/api/attachment?id=gmail%3Am1&n=0" }, { name: "a.png", url: "/api/attachment?id=gmail%3Am1&n=1" }];
  const card = renderMessageCard({ source: "gmail", from_name: "Alice", from_address: "a@example.com", files }, true, false);
  const links = [];
  (function walk(n) { (n.childNodes || n.children || []).forEach((c) => { if (c.className === "bento-msg__file") links.push(c); walk(c); }); })(card);
  assert.deepEqual(links.map((l) => [l.textContent, l.href, l.target]),
    files.map((f) => [f.name, f.url, "_blank"]));
});

test("thread card (Gmail): a file Bento couldn't hold is named, and says where it is instead of opening empty", () => {
  const card = renderMessageCard({ source: "gmail", from_name: "Alice", from_address: "a@example.com", files: [{ name: "film.mov", url: "" }] }, true, false);
  const shown = [];
  (function walk(n) { (n.childNodes || n.children || []).forEach((c) => { if (c.className === "bento-msg__file") shown.push(c); walk(c); }); })(card);
  assert.deepEqual(shown.map((n) => [n.textContent, n.href]), [["film.mov (too big for Bento; open in Gmail)", ""]]);
  // The files are the whole message: Bento has it all, so it doesn't send him to Gmail for the text.
  const said = [];
  (function walk(n) { said.push(n.textContent || ""); (n.childNodes || n.children || []).forEach(walk); })(card);
  assert.match(said.join(" "), /\(no message text\)/);
  assert.doesNotMatch(said.join(" "), /Only the preview was captured/);
});

test("thread toolbar (Gmail): Report spam and Open in Gmail are real actions; Add to tasks is greyed with a specific reason", () => {
  global.currentThread = { thread_id: "gmail:abc", source: "gmail", account: "me@x.com", messages: [{ source: "gmail" }] };
  const toolbar = messageToolbar();

  // Report spam is a real Gmail action now -- enabled, not greyed.
  const spam = buttonNamed(toolbar, "Report spam");
  assert.ok(spam && !spam.disabled, "Report spam is an enabled action for Gmail");
  // Open in Gmail is a real link-out.
  const openGmail = buttonNamed(toolbar, "Open in Gmail");
  assert.ok(openGmail && !openGmail.disabled, "Open in Gmail is an enabled action for Gmail");
  // Add to tasks stays greyed, but with the SPECIFIC reason, not a bare "not available".
  const tasks = buttonNamed(toolbar, "Add to tasks — Gmail Tasks isn't connected to Bento");
  assert.ok(tasks && tasks.disabled, "Add to tasks is disabled with its specific reason");
  assert.doesNotMatch(tasks.title, /— not available$/, "the reason is specific, not the generic fallback");

  const archive = buttonNamed(toolbar, "Archive");
  assert.ok(archive && !archive.disabled, "Archive stays enabled");
});

test("thread toolbar (chat): Report spam is greyed with a specific reason, on inline and overflow paths", () => {
  global.currentThread = { thread_id: "messenger:t1", source: "messenger", account: "", messages: [{ source: "messenger" }] };
  const toolbar = messageToolbar();
  // Only Gmail mail can be reported as spam, so a chat source greys it -- with that reason -- on both
  // the inline secondary button and the narrow-screen overflow item.
  const spams = allButtons(toolbar).filter(
    (b) => b.getAttribute("aria-label") === "Report spam — only Gmail mail can be reported as spam"
  );
  assert.ok(spams.length >= 2, "Report spam is greyed on both the inline and overflow paths");
  assert.ok(spams.every((b) => b.disabled), "every greyed Report spam button is disabled");
});

test("thread toolbar (archived): Move to Inbox shows for Gmail only, and only in the Archived view", () => {
  const offered = (source) => {
    global.currentThread = { thread_id: source + ":t9", source: source, account: "", messages: [{ source: source }] };
    return !!buttonNamed(messageToolbar(), "Move to Inbox");
  };
  assert.equal(offered("gmail"), false);
  global.isArchivedView = () => true;
  try {
    assert.deepEqual(["gmail", "slack", "messages", "messenger"].map(offered), [true, false, false, false]);
  } finally {
    global.isArchivedView = () => false;
  }
});

test("gmailThreadUrl: opens the thread in Gmail with the account's authuser", () => {
  assert.equal(
    gmailThreadUrl({ thread_id: "gmail:18f0abc", account: "me@x.com" }),
    "https://mail.google.com/mail/u/0/?authuser=me%40x.com#all/18f0abc"
  );
  // No account -> no authuser query; no id -> no link.
  assert.equal(gmailThreadUrl({ thread_id: "gmail:18f0abc" }), "https://mail.google.com/mail/u/0/#all/18f0abc");
  assert.equal(gmailThreadUrl({ thread_id: "" }), "");
});

const { pickerLabelsForAccount } = require("../../web/static/app-picker.js");

test("label picker: an account's own labels and Bento-only ones, never another Gmail account's (a2821)", () => {
  const saved = { nav: global.nav, labels: global.labels };
  global.labels = [{ id: 1, path: "Mine" }, { id: 2, path: "Theirs" }, { id: 3, path: "Bento" }];
  global.nav = { accounts: [
    { address: "a@example.com", labels: [{ id: 1, path: "Mine", mirror_pending: true }] },
    { address: "b@example.com", labels: [{ id: 2, path: "Theirs" }, { id: 3, path: "Bento", local_only: true }] },
    { address: "slack", labels: [] },
  ] };
  const offered = (account) => pickerLabelsForAccount(account).map((l) => l.path);
  assert.deepEqual(offered("a@example.com"), ["Mine", "Bento"]);
  assert.equal(pickerLabelsForAccount("a@example.com")[0].mirror_pending, true, "the account's own flags are kept");
  assert.equal(pickerLabelsForAccount("a@example.com")[1].local_only, true);
  assert.deepEqual(offered("b@example.com"), ["Theirs", "Bento"]);
  assert.deepEqual(offered("slack"), ["Bento"]);
  assert.deepEqual(offered(""), ["Bento"], "mixed or unknown accounts get only what works anywhere");
  Object.assign(global, saved);
});
