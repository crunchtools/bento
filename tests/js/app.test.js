// Unit tests for the web app's pure source/kind helpers (web/static/app.js). The file's DOM IIFE
// bails under node, so requiring it yields only the module-scope helpers -- the single predicate that
// decides "chat, not mail" and the account-kind label. The rest of the web UI (reply boxes, view
// modes, rendering) is exercised by the Playwright flow harness in tests/browser.
const { test, mock } = require("node:test");
const assert = require("node:assert/strict");

const { isChatSource, controlReason, accountKindLabel, deleteControl, mirrorOn, trashNote, reportSpamControl, messengerThreadUrl, detailOwnMessages, linkedinThreadUrl, pickerTarget, viewTabForPaint, pendingToShow, addReaction, heldLines, slackThreadUrl, removeReaction, reactionIsMine, selfInitial, avatarTextColor, isMediaPlaceholder, sendTrouble, failedSends, mediaTiles, photoLines, isAttachmentLine, capability, reactionSet, reactionReactors, isSingleEmoji, _setSources } = require("../../web/static/app.js");

// The source declarations as GET /api/sources serves them (bento.sources), loaded once so every control
// reads the capability table instead of a source name (spec 003 §3.7, S10/D1). Only the fields the web
// controls read are kept: per-action tier, each n/a reason, and the spam-is-e2ee-only runtime flag. The
// app-shell fetch does this in the browser; under node the tests load it by hand before anything renders.
// The source declarations, generated from SourceDescriptor.to_api() (one source of truth, kept current by
// tests/test_source_fixtures.py) so this mirror can never drift from the real descriptors again.
const BENTO_SOURCES_FIXTURE = require("./sources.api.json");
_setSources(BENTO_SOURCES_FIXTURE);

test("isChatSource: Slack, Messages and Messenger are chat; Gmail and the unknown are not", () => {
  assert.equal(isChatSource("slack"), true);
  assert.equal(isChatSource("messages"), true);
  assert.equal(isChatSource("messenger"), true);
  assert.equal(isChatSource("gmail"), false);
  assert.equal(isChatSource(""), false);
  assert.equal(isChatSource(undefined), false);
  assert.equal(isChatSource("Slack"), false); // exact token only
});

test("deleteControl: Messenger w/ the mirror on deletes the chat (irreversible, confirmed); else trash", () => {
  const m = deleteControl("messenger", true);
  assert.equal(m.label, "Delete chat");
  assert.equal(m.verb, "delete");
  assert.ok(m.confirm.length > 0); // an explicit confirm for the irreversible Messenger delete
  // Messenger with the mirror OFF can only trash locally, so no scary confirm that Bento can't honour.
  assert.deepEqual(deleteControl("messenger", false), { label: "Delete", verb: "trash", confirm: "" });
  // A text is never deleted at Google Messages: archived there when the mirror is on, and the button says so.
  assert.deepEqual(deleteControl("messages", true), { label: "Delete here, archive in Google Messages", verb: "trash", confirm: "" });
  const live = { messages_mirror: { enabled: true, dry_run: false }, messenger_mirror: { enabled: true, dry_run: true } };
  assert.deepEqual(["messages", "messenger", "gmail"].map((s) => mirrorOn(s, live)), [true, true, false]);
  assert.deepEqual([mirrorOn("messages", { messages_mirror: { enabled: true, dry_run: true } }), mirrorOn("messages", null)], [false, false]);
  assert.equal(deleteControl("messages", false).label, "Delete");
  for (const src of ["gmail", "slack", "", undefined]) {
    const c = deleteControl(src, true); // no mirror flag of its own
    assert.equal(c.label, "Delete");
    assert.equal(c.verb, "trash"); // Bento-local trash, reversible via the undo toast
    assert.equal(c.confirm, ""); // no confirm needed
  }
  // LinkedIn's delete is always the irreversible "Delete chat" (no mirror toggle), behind a confirm that
  // names LinkedIn; the verb is "delete" (the server refuses it unless that confirm armed it) (a2820).
  const li = deleteControl("linkedin", false, "Ned Porter");
  assert.equal(li.label, "Delete chat");
  assert.equal(li.verb, "delete");
  assert.match(li.confirm, /Delete chat with Ned Porter in LinkedIn\. This can't be undone\./);
});

test("pickerTarget: a picker compose resolves to one existing conversation, or stays open with a why (S10/D3)", () => {
  const recs = [
    { name: "Ned Porter", thread_id: "example:2-aaa" },
    { name: "John Smith", thread_id: "" }, // a shared name the recipients list collapsed to no thread
  ];
  // A matched, unambiguous name resolves to its thread (trim + case-insensitive).
  assert.deepEqual(pickerTarget("Ned Porter", recs, false), { thread_id: "example:2-aaa" });
  assert.deepEqual(pickerTarget("  ned porter ", recs, false), { thread_id: "example:2-aaa" });
  // A strict picker (allowNew=false: Slack, Google Messages, LinkedIn) refuses an unknown or shared name.
  assert.match(pickerTarget("Nobody", recs, false).error, /Pick someone you already have a conversation with/);
  assert.match(pickerTarget("John Smith", recs, false).error, /More than one conversation/);
  // A search picker (allowNew=true: Messenger) sends an empty thread_id for an unknown name -- the service's
  // own New-message search starts the chat -- but still resolves a known name to its thread.
  assert.deepEqual(pickerTarget("Nobody", recs, true), { thread_id: "" });
  assert.deepEqual(pickerTarget("Ned Porter", recs, true), { thread_id: "example:2-aaa" });
  // An empty or whitespace-only To is refused on BOTH picker kinds, so Send stays disabled and no compose goes
  // out without a recipient -- even a search picker needs a typed name before its New-message search can run.
  for (const allowNew of [false, true]) {
    assert.match(pickerTarget("", recs, allowNew).error, /Type who you want to message/);
    assert.match(pickerTarget("   ", recs, allowNew).error, /Type who you want to message/);
    assert.match(pickerTarget(null, recs, allowNew).error, /Type who you want to message/);
  }
});

test("failedSends: a failed LinkedIn reply is restored to its thread like a Messenger one (a2820)", () => {
  const drafts = [
    { id: 7, source: "linkedin", kind: "reply", thread_id: "linkedin:2-abc", state: "draft",
      result: "no report; check LinkedIn before retrying", body: "on it", updated_at: "2026-12-30T00:00:00Z" },
  ];
  const restored = failedSends(drafts, "linkedin:2-abc", new Set());
  assert.equal(restored.length, 1);
  assert.equal(restored[0].draftId, 7);
  assert.equal(restored[0].body, "on it");
});

test("trashNote: says texts are archived in Google Messages, only when they will be", () => {
  const texts = ["messages:c1", "messages:c2"];
  assert.equal(trashNote("trash", ["messages:c1"], true), "; archives it in Google Messages");
  assert.equal(trashNote("trash", texts, true), "; archives them in Google Messages");
  assert.equal(trashNote("trash", texts, false), ""); // the mirror is off, or a dry run (mirrorOn's own test)
  assert.equal(trashNote("trash", ["messages:c1", "gmail:t1"], true), "");
  assert.equal(trashNote("archive", texts, true), "");
});

test("capability: tier and n/a reason come from the declaration, fail closed on a miss (S10/D1)", () => {
  // The tier is read from the declaration; a non-n/a action carries no reason.
  assert.deepEqual(capability("gmail", "spam"), { tier: "native", reason: "" });
  assert.deepEqual(capability("slack", "label"), { tier: "bento", reason: "" });
  assert.deepEqual(capability("messenger", "label"), { tier: "bento", reason: "" }); // Bento-local labels (a2852)
  // An n/a action carries the plugin's own one-line reason.
  assert.deepEqual(capability("slack", "spam"), { tier: "n/a", reason: "Slack has no report-spam" });
  assert.deepEqual(capability("linkedin", "spam"), { tier: "n/a", reason: "LinkedIn's own Report/Block is the path" });
  // Fail closed: an unknown source, an unknown action, or a source not in the loaded map -> n/a, no reason.
  assert.deepEqual(capability("nope", "spam"), { tier: "n/a", reason: "" });
  assert.deepEqual(capability("gmail", "teleport"), { tier: "n/a", reason: "" });
});

test("capability: declarations that never loaded fail closed (every control greys)", () => {
  _setSources(null);
  try {
    assert.deepEqual(capability("gmail", "spam"), { tier: "n/a", reason: "" });
    assert.deepEqual(reportSpamControl("gmail", false), { active: false, reason: "" });
  } finally {
    _setSources(BENTO_SOURCES_FIXTURE); // restore for the rest of the file
  }
});

test("reportSpamControl: Gmail live (no confirm); Messenger e2ee live w/ confirm; greyed w/ the declared reason otherwise", () => {
  // Messenger (declared spam_requires_e2ee) on an e2ee chat: live, behind a confirm before the outbound report.
  const enc = reportSpamControl("messenger", true);
  assert.equal(enc.active, true);
  assert.equal(enc.verb, "spam");
  assert.ok(enc.confirm.length > 0);
  // Messenger non-e2ee: greyed with the encrypted-only RUNTIME reason (not a declared n/a reason), never hidden.
  const plain = reportSpamControl("messenger", false);
  assert.equal(plain.active, false);
  assert.ok(/encrypted/i.test(plain.reason));
  // Slack and Google Messages declare spam n/a: greyed, each with the plugin's own reason.
  for (const [src, why] of [["slack", /Slack has no report-spam/], ["messages", /Google Messages has no report-spam/]]) {
    const c = reportSpamControl(src, true);
    assert.equal(c.active, false);
    assert.match(c.reason, why);
  }
  // LinkedIn declares spam n/a with its OWN reason -- it must NOT fall through to the live Gmail spam path.
  const li = reportSpamControl("linkedin", true);
  assert.equal(li.active, false);
  assert.match(li.reason, /LinkedIn's own Report\/Block/);
  // Gmail: a normal, live spam report with no extra confirm (native, not e2ee-gated).
  const g = reportSpamControl("gmail", false);
  assert.equal(g.active, true);
  assert.equal(g.verb, "spam");
  assert.equal(g.confirm, "");
});

test("messengerThreadUrl: e2ee vs plain messenger.com link; empty for any other source", () => {
  // e2ee chat -> the /e2ee/t/ surface; the cid is the thread_id without the "messenger:" prefix.
  assert.equal(
    messengerThreadUrl({ source: "messenger", thread_id: "messenger:123", e2ee: true }),
    "https://www.messenger.com/e2ee/t/123/"
  );
  // plain chat -> /t/.
  assert.equal(
    messengerThreadUrl({ source: "messenger", thread_id: "messenger:456", e2ee: false }),
    "https://www.messenger.com/t/456/"
  );
  // Non-Messenger sources have no Messenger link.
  for (const src of ["gmail", "slack", "messages"]) {
    assert.equal(messengerThreadUrl({ source: src, thread_id: "x:1", e2ee: true }), "");
  }
  // Defensive: a missing thread, or a Messenger row with no cid, yields "".
  assert.equal(messengerThreadUrl(null), "");
  assert.equal(messengerThreadUrl({ source: "messenger", thread_id: "messenger:" }), "");
});

test("messengerThreadUrl: an archived encrypted chat opens in Messenger's archive, the one place it shows (a3048)", () => {
  const at = (e2ee, archived) => messengerThreadUrl({ source: "messenger", thread_id: "messenger:123", e2ee, archived });
  assert.equal(at(true, true), "https://www.messenger.com/archived/t/123/");
  // Everything else keeps the address it had: an encrypted chat in the inbox, and an ordinary chat either way.
  assert.equal(at(true, false), "https://www.messenger.com/e2ee/t/123/");
  assert.equal(at(false, true), "https://www.messenger.com/t/123/");
  assert.equal(at(false, false), "https://www.messenger.com/t/123/");
});

test("linkedinThreadUrl: rebuilds the linkedin.com thread link; empty for any other source", () => {
  // The cid is the thread_id without the "linkedin:" prefix -- exactly the /messaging/thread/<cid>/ fragment.
  assert.equal(
    linkedinThreadUrl({ source: "linkedin", thread_id: "linkedin:2-abc==" }),
    "https://www.linkedin.com/messaging/thread/2-abc==/"
  );
  // A bare cid (no prefix) still rebuilds.
  assert.equal(
    linkedinThreadUrl({ source: "linkedin", thread_id: "2-xyz==" }),
    "https://www.linkedin.com/messaging/thread/2-xyz==/"
  );
  // Non-LinkedIn sources have no LinkedIn link.
  for (const src of ["gmail", "slack", "messages", "messenger"]) {
    assert.equal(linkedinThreadUrl({ source: src, thread_id: "x:1" }), "");
  }
  // Defensive: a missing thread, or a LinkedIn row with no cid, yields "".
  assert.equal(linkedinThreadUrl(null), "");
  assert.equal(linkedinThreadUrl({ source: "linkedin", thread_id: "linkedin:" }), "");
});

test("controlReason: a real LinkedIn bubble can reply/react; only its list-preview row is greyed (a2820)", () => {
  // A real harvested LinkedIn bubble ("linkedin:M…") can be replied to and reacted to -- no reason.
  assert.equal(controlReason("linkedin", "reply", "linkedin:M2-abc_1"), "");
  assert.equal(controlReason("linkedin", "react", "linkedin:M2-abc_1"), "");
  // Only the list-PREVIEW row ("linkedin:L…", not yet a bubble) is greyed, like Google Messages: react says
  // "only a preview", reply says that plus "use the box below".
  assert.ok(/preview of this message/i.test(controlReason("linkedin", "react", "linkedin:L2-abc_1")));
  assert.match(controlReason("linkedin", "reply", "linkedin:L2-abc_1"), /box below/);
  assert.equal(controlReason("linkedin", "star", "linkedin:L2-abc_1"), "");
  // Sources that can act have no reason (the control stays live).
  assert.equal(controlReason("slack", "reply"), "");
  assert.equal(controlReason("slack", "react"), "");
  assert.equal(controlReason("messenger", "react"), "");
});

test("pendingToShow: keeps an optimistic send until its text is harvested, then reconciles it away", () => {
  const pending = [
    { id: "pending:1", body: "see you at 8" },
    { id: "pending:2", body: "Running late!" },
  ];
  const server = [
    { body_text: "hello" },
    { body_text: "  SEE you  at 8 " }, // the harvested bubble for pending:1 (whitespace/case differ)
  ];
  const still = pendingToShow(pending, server);
  assert.deepEqual(still.map((p) => p.id), ["pending:2"]); // pending:1 reconciled, pending:2 not yet
  // Nothing harvested yet -> both still shown.
  assert.equal(pendingToShow(pending, []).length, 2);
  // Defensive: empty/absent inputs.
  assert.deepEqual(pendingToShow(null, null), []);
});

test("pendingToShow: an older message with the same words does not hide a new or failed send (a2795 M19)", () => {
  const ts = Date.parse("2026-12-30T10:35:20Z") / 1000;
  const mine = [{ id: "pending:1", body: "ok", ts, failed: true }];
  assert.equal(pendingToShow(mine, [{ body_text: "ok", timestamp: "2026-12-23T09:00:00+00:00" }]).length, 1);
  // Messenger's own copy, stamped to the minute, does settle it.
  assert.equal(pendingToShow(mine, [{ body_text: "ok", timestamp: "2026-12-30T10:35:00+00:00" }]).length, 0);
});

test("pendingToShow: Slack's own way of writing a link, an & or an emoji still settles the send (a2805)", () => {
  const mine = [{ id: "pending:1", body: "R&D <3 see https://example.com/a?b=1&c=2 \u2764\ufe0f" }];
  const back = "R&amp;D &lt;3 see <https://example.com/a?b=1&amp;c=2> \u2764";
  assert.deepEqual(pendingToShow(mine, [{ body_text: back }]), []);
  assert.equal(pendingToShow(mine, [{ body_text: "R&amp;D" }]).length, 1);
});

test("failedSends: a reload puts back this thread's failed replies, and only those (a2795 M19)", () => {
  const draft = (over) => Object.assign({ id: 1, source: "messenger", kind: "reply", thread_id: "messenger:42",
    state: "draft", result: "no reply box", body: "hello", updated_at: "2026-12-30T10:00:00+00:00" }, over);
  const drafts = [
    draft({ id: 9, body: "later", updated_at: "2026-12-30T11:00:00+00:00" }),
    draft({ id: 1 }),
    draft({ id: 2, thread_id: "messenger:43" }), // another conversation
    draft({ id: 3, state: "queued" }), // still on its way
    draft({ id: 4, result: "" }), // never tried
    draft({ id: 5, source: "slack" }),
    draft({ id: 6 }), // already handled on this page
  ];
  const back = failedSends(drafts, "messenger:42", new Set([6]));
  assert.deepEqual(back.map((p) => [p.draftId, p.body, p.failed, p.why]),
    [[1, "hello", true, "no reply box"], [9, "later", true, "no reply box"]]);
  assert.deepEqual(failedSends(null, "messenger:42", new Set()), []);
});

test("mediaTiles: each kind says what it is and where it opens (a2795 media)", () => {
  const home = "https://www.messenger.com/t/42/";
  const tile = (media, over) => mediaTiles(Object.assign({ source: "messenger", media }, over), home)[0];
  assert.deepEqual(tile([{ kind: "video", url: "", title: "" }], { photos: [{ url: "/api/media?id=P1" }] }),
    { kind: "video", label: "Video", detail: "Open in Messenger", url: home, thumb: "/api/media?id=P1" });
  assert.equal(tile([{ kind: "video" }]).thumb, "");
  assert.equal(tile([{ kind: "link", url: "https://example.com/a", title: "A" }], { photos: [{ url: "/api/media?id=P2" }] }).thumb,
    "/api/media?id=P2"); // a shared link's own picture
  assert.deepEqual(tile([{ kind: "link", url: "https://www.facebook.com/share/r/abc/", title: "Trail map" }]),
    { kind: "link", label: "Trail map", detail: "facebook.com", url: "https://www.facebook.com/share/r/abc/", thumb: "" });
  assert.equal(tile([{ kind: "link", url: "javascript:alert(1)", title: "x" }]).url, home);
  assert.equal(tile([{ kind: "call", url: "", title: "Video call · 10 mins" }]).label, "Video call · 10 mins");
  assert.equal(tile([{ kind: "call", url: "", title: "" }]).label, "Call");
  // Stored before media was kept: read from the line itself.
  assert.equal(tile([], { body_text: "One audio file attached" }).label, "Voice message");
  assert.equal(tile([], { body_text: "One file attached" }).label, "File");
  assert.equal(tile([], { body_text: "One rich content attachment attached" }).label, "Shared content");
  assert.equal(tile([], { body_text: "One image attached" }), undefined);
  assert.deepEqual(mediaTiles({ source: "gmail", body_text: "One file attached" }, home), []);
});

test("mediaTiles: a Messenger file is titled by its name and opens from Bento once it has a copy (a2936)", () => {
  const home = "https://www.messenger.com/t/42/";
  const line = "One file attached, named plan, v2.txt";
  const media = [{ kind: "file", url: "", title: "plan, v2.txt" }];
  const tiles = (over) => mediaTiles({ source: "messenger", body_text: line, media, ...over }, home);
  const kept = "/api/attachment?id=messenger%3AM42_a&n=0";
  assert.deepEqual(tiles({ files: [{ name: "plan, v2.txt", url: kept, link: "" }] }),
    [{ kind: "file", label: "plan, v2.txt", detail: "Download", url: kept, thumb: "" }]);
  assert.equal(tiles({ files: [{ name: "Plan.PDF", url: kept }] })[0].detail, "Open");
  const there = [{ kind: "file", label: "plan, v2.txt", detail: "Open in Messenger", url: home, thumb: "" }];
  assert.deepEqual(tiles({ files: [{ name: "plan, v2.txt", url: "" }] }), there); // no copy: too big, or not yet
  assert.deepEqual(tiles({}), there);
  assert.deepEqual(tiles({ media: [{ kind: "file", url: "", title: "" }] }), there); // stored before its name was kept
  assert.deepEqual(tiles({ media: [] }), there);
  assert.equal(isAttachmentLine(line), true); // the tile says it, so the line goes
  assert.equal(isAttachmentLine("the file attached, named by me"), false);
});

test("accountKindLabel: each known kind has its own label, unknown falls back to Gmail", () => {
  assert.equal(accountKindLabel("slack"), "Slack");
  assert.equal(accountKindLabel("messages"), "Messages");
  assert.equal(accountKindLabel("messenger"), "Messenger");
  assert.equal(accountKindLabel("linkedin"), "LinkedIn");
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
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
    insertBefore(c, before) {
      const added = c.tagName === "#fragment" ? c.children.splice(0) : [c];
      added.forEach((n) => { n.parentNode = this; });
      this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, ...added);
      return c;
    },
    remove() {
      const p = this.parentNode;
      if (p && Array.isArray(p.children)) { const i = p.children.indexOf(this); if (i >= 0) p.children.splice(i, 1); }
      this.parentNode = null;
    },
    focus() {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    addEventListener(type, fn) { (this._listeners || (this._listeners = {}))[type] = fn; },
    // Fire the latest click handler so a test can exercise a toolbar button's behaviour (the arming of a live
    // Delete/Report-spam confirm), not just its label/disabled state.
    click() {
      const fn = this._listeners && this._listeners.click;
      if (fn) fn({ stopPropagation() {}, preventDefault() {}, currentTarget: this, target: this });
    },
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
function buttonByClass(root, cls) {
  return allButtons(root).find((b) => (b.className || "").indexOf(cls) >= 0);
}

// A minimal DOM and the cross-file collaborators the render path invokes. The source predicates are
// the REAL ones (so the gating is genuinely exercised); the rest are inert stubs -- they only build
// throwaway nodes we never assert on.
const docBody = makeNode("body");
global.document = {
  createElement: makeNode,
  createElementNS: (_ns, tag) => makeNode(tag),
  createTextNode: (t) => ({ nodeType: 3, tagName: "#text", textContent: String(t) }),
  createDocumentFragment: () => makeNode("#fragment"),
  documentElement: makeNode("html"),
  body: docBody,
  getElementById: (id) => walkNodes(docBody).find((n) => n.id === id) || null,
  querySelector: () => null, // app-helpers.js's load-time applyTheme() looks up the theme-color meta
  addEventListener() {},
  removeEventListener() {},
};
global.window = { print() {}, open() {}, addEventListener() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }) };
global.localStorage = { getItem: () => null, setItem() {} };
global.el = function (tag, className, text) { const n = makeNode(tag); if (className) n.className = className; if (text != null) n.textContent = text; return n; };
global.svgIcon = function (name) { const n = makeNode("svg"); n.icon = name; return n; };
global.bentoIsChatSource = isChatSource;      // real predicate under test
global.bentoCapability = capability;          // real declaration lookup the toolbar/cards read (S10/D2)
global.bentoReactionSet = reactionSet;        // real declaration lookup the react picker reads (any-emoji sources)
global.bentoReactionReactors = reactionReactors; // real declaration lookup the reactor-names hover reads (a2875)
global.bentoIsSingleEmoji = isSingleEmoji;    // real validator the any-emoji input uses (mirrors emoji.py)
global.bentoControlReason = controlReason;
global.bentoMirrorOn = mirrorOn;
global.bentoDeleteControl = deleteControl;    // real control under test (toolbar Delete)
global.bentoReportSpamControl = reportSpamControl; // real control under test (toolbar Report spam)
global.bentoMessengerThreadUrl = messengerThreadUrl; // real helper under test (toolbar Open in Messenger)
global.bentoMediaTiles = mediaTiles; // real
global.bentoPhotoLines = photoLines; // real
global.bentoIsMediaPlaceholder = isMediaPlaceholder; // real
global.bentoIsAttachmentLine = isAttachmentLine; // real
global.bentoIsMediaPlaceholder = isMediaPlaceholder; // real
global.selfIdent = { name: "", address: "" };
global.bentoSlackThreadUrl = slackThreadUrl; // real helper under test (toolbar Open in Slack)
global.bentoLinkedinThreadUrl = linkedinThreadUrl; // real helper under test (toolbar Open in LinkedIn)
global.bentoAvatarTextColor = avatarTextColor; // real
global.senderColor = () => "#336699";
global.isOwnMessage = () => false;
global.isArchivedView = () => false;
global.selfInitial = () => "S";
global.addAvatarPhoto = (av) => av;
global.labelChipRow = () => global.el("div");
global.formatDetailDate = () => "";
global.parseDate = () => null;
global.isArchivedView = () => false; // the toolbar reads these two to decide whether to offer Move to Inbox
global.isTrashView = () => false;
global.allThreads = [];
global.searchResults = [];
global.currentThread = { thread_id: "t1", source: "gmail", account: "", messages: [{ source: "gmail" }] };

global.bentoSendTrouble = sendTrouble; // real helper under test (shared failed-send wording)
const { textSendsToShow, textSendBubble, queueText } = require("../../web/static/app-texts.js");
// The shared email-action descriptors (app-helpers.js) the reader toolbar and the list bulk toolbar both
// draw their icon + wording from, so the real BENTO_ACTIONS is what the reader toolbar renders here (a2885).
const { BENTO_ACTIONS, BENTO_BULK_ORDER } = require("../../web/static/app-helpers.js");
global.BENTO_ACTIONS = BENTO_ACTIONS;
global.watchReaction = () => undefined; // app-actions.js
global.messageBoxToKeep = () => null; // app-composer.js: no message box on this page
const { renderMessageCard, messageToolbar, gmailThreadUrl, markThreadReadOnOpen } = require("../../web/static/app-thread.js");
// A reaction redraws the conversation on screen (a3041), which reads these from the other page files.
global.renderedThreadId = "";
global.toggleSummary = makeNode("button");
global.toggleOriginal = makeNode("button");

test("reader toolbar renders the shared BENTO_ACTIONS set (a2885: one source of truth with the list bulk toolbar)", () => {
  const saved = global.currentThread;
  global.currentThread = { thread_id: "t1", source: "gmail", account: "", unread: true, messages: [{ source: "gmail" }] };
  const tb = messageToolbar();
  global.currentThread = saved;
  // Every shared bulk action's tooltip must appear in the reader toolbar. Mark read/unread is one toggling
  // button in the reader (the bulk toolbar shows both), so it's checked separately; the rest match exactly.
  for (const key of BENTO_BULK_ORDER) {
    if (key === "read" || key === "unread") continue;
    assert.ok(buttonNamed(tb, BENTO_ACTIONS[key].label),
      "reader toolbar missing shared action: " + BENTO_ACTIONS[key].label);
  }
  const markBtn = allButtons(tb).find((b) =>
    /^Mark (read|unread)$/.test(b.getAttribute("aria-label") || b.title || ""));
  assert.ok(markBtn, "reader toolbar has a Mark read/unread button from the shared set");
});

test("thread card: a LinkedIn picture is drawn once and opens; one Bento has no copy of opens in LinkedIn (a2913)", () => {
  const saved = global.currentThread;
  global.currentThread = { thread_id: "linkedin:2-abc", source: "linkedin", account: "linkedin", messages: [] };
  const photo = { id: "P1", mime: "image/png", url: "/api/media?id=P1" };
  const show = (body_text, photos, source) => {
    const card = renderMessageCard({ source: source || "linkedin", from_name: "Ann", message_id: "linkedin:M1", body_text, snippet: body_text, photos }, true, false);
    const nodes = walkNodes(card);
    const named = (c) => nodes.filter((n) => String(n.className).split(" ").includes(c));
    return { body: named("bento-message__body").length, pictures: named("bento-msg__photo").length,
      opens: named("bento-msg__photolink").concat(named("bento-msg__media--photo")).map((n) => n.href) };
  };
  const there = "https://www.linkedin.com/messaging/thread/2-abc/";
  assert.deepEqual(show("[Photo]", [photo]), { body: 0, pictures: 1, opens: [photo.url] });
  assert.deepEqual(show("Look\n[Photo]", [photo]), { body: 1, pictures: 1, opens: [photo.url] });
  assert.deepEqual(show("[Photo]", []), { body: 0, pictures: 0, opens: [there] });
  assert.deepEqual(show("[Photo]\n[Photo]", [photo]), { body: 0, pictures: 1, opens: [photo.url, there] });
  assert.deepEqual(show("[Photo]", [], "slack"), { body: 1, pictures: 0, opens: [] }); // only LinkedIn's rows say it so
  global.currentThread = saved;
  assert.equal(photoLines({ source: "linkedin", body_text: "Look\n[Photo]" }).message.body_text, "Look");
});

test("thread card (Gmail): React opens a free emoji input, not the quick six (a2850/B7)", () => {
  // Gmail takes any single emoji (reaction_set "any"), so the card shows React and its menu is a free emoji
  // input rather than a fixed set. #140 had briefly hidden it because reactionPicker threw with no quick set;
  // the picker now branches on the any-emoji set, so the button is back for Gmail B7 without throwing.
  let card;
  assert.doesNotThrow(() => {
    card = renderMessageCard({ source: "gmail", from_name: "Alice", from_address: "a@example.com",
      message_id: "gmail:M1" }, true, false);
  });
  const react = buttonNamed(card, "React");
  assert.ok(react && !react.disabled, "React is offered for Gmail");
  // The menu is the free input, not a quick-six emoji button.
  assert.ok(walkNodes(card).some((n) => n.tagName === "input" && (n.className || "").indexOf("bento-react__anyinput") >= 0),
    "a free emoji input is offered");
  assert.equal(allButtons(card).filter((b) => (b.className || "").indexOf("bento-react__emoji") >= 0).length, 0,
    "no fixed quick-six buttons for an any-emoji source");
});

test("thread card: every chat message offers Forward, greyed when it has no text; mail has it under the thread (a2915)", () => {
  const saved = { openEditor: global.openEditor, currentThread: global.currentThread };
  const opened = [];
  global.openEditor = (...args) => opened.push(args);
  const forward = (source, text) => {
    global.currentThread = { thread_id: source + ":c1", source, messages: [] };
    return buttonNamed(renderMessageCard({ source, from_name: "Ann", message_id: source + ":m1", body_text: text }, true, false), "Forward");
  };
  for (const source of ["messenger", "linkedin", "slack", "messages"]) {
    forward(source, "Lunch?").click();
    assert.deepEqual(opened.pop(), ["forward", source + ":c1", source + ":m1"]);
    for (const none of ["", "(no body captured)\n"]) {
      const empty = allButtons(renderMessageCard({ source, message_id: source + ":m2", body_text: none }, true, false))
        .find((b) => /^Forward/.test(b.getAttribute("aria-label") || b.title));
      assert.ok(empty.disabled, source + ": nothing to forward");
    }
  }
  assert.equal(forward("gmail", "Lunch?"), undefined);
  Object.assign(global, saved);
});

test("thread card: Reply on a Slack message says which message, so it goes in that one's thread (a2910)", () => {
  const saved = { openEditor: global.openEditor, currentThread: global.currentThread };
  const opened = [];
  global.openEditor = (...args) => opened.push(args);
  for (const source of ["slack", "gmail"]) {
    global.currentThread = { thread_id: source + ":c1", source, messages: [] };
    buttonNamed(renderMessageCard({ source, from_name: "Ann", message_id: source + ":m1", body_text: "Lunch?" }, true, false), "Reply").click();
  }
  assert.deepEqual(opened, [["reply", "slack:c1", "slack:m1"], ["reply", "gmail:c1", ""]]);
  Object.assign(global, saved);
});

test("thread card (Gmail): typing an emoji POSTs an add, a non-emoji is refused inline (a2850/B7)", () => {
  const saved = { post: global.postJSON, ct: global.currentThread, toast: global.showToast, dc: global.detailContent,
    vm: global.viewMode, add: global.bentoAddReaction, rm: global.bentoRemoveReaction, mine: global.bentoReactionIsMine };
  const posts = [];
  global.postJSON = (url, body) => { posts.push({ url, body }); return Promise.resolve({}); };
  global.showToast = () => null;
  global.detailContent = Object.assign(makeNode("div"), { querySelectorAll: () => [] }); // no cards on it
  global.viewMode = "full";
  global.bentoAddReaction = addReaction;
  global.bentoRemoveReaction = removeReaction;
  global.bentoReactionIsMine = reactionIsMine;
  global.currentThread = { thread_id: "gmail:t1", source: "gmail", account: "", messages: [] };
  const card = renderMessageCard({ source: "gmail", from_name: "Alice", message_id: "gmail:M1" }, true, false);
  const input = walkNodes(card).find((n) => n.tagName === "input" && (n.className || "").indexOf("bento-react__anyinput") >= 0);
  const add = allButtons(card).find((b) => (b.className || "").indexOf("bento-react__anyadd") >= 0);
  const err = walkNodes(card).find((n) => (n.className || "").indexOf("bento-react__anyerr") >= 0);
  // A bare arrow is not a single emoji: refused inline, nothing POSTed.
  input.value = "→"; // "→"
  add.click();
  assert.equal(posts.length, 0);
  assert.equal(err.hidden, false);
  // A real emoji POSTs an add (remove:false) to the shared react endpoint.
  input.value = "✅"; // "✅"
  add.click();
  assert.deepEqual(posts.map((p) => [p.url, p.body.source_message_id, p.body.emoji, p.body.remove]),
    [["/api/messenger/react", "M1", "✅", false]]);
  // The Enter key submits the same way the Add button does.
  input.value = "\u{1F389}"; // 🎉
  input._listeners.keydown({ key: "Enter", stopPropagation() {}, preventDefault() {} });
  assert.deepEqual(posts.map((p) => p.body.emoji), ["✅", "\u{1F389}"]);
  Object.assign(global, { postJSON: saved.post, currentThread: saved.ct, showToast: saved.toast,
    detailContent: saved.dc, viewMode: saved.vm, bentoAddReaction: saved.add,
    bentoRemoveReaction: saved.rm, bentoReactionIsMine: saved.mine });
});

test("reactionSet: Gmail is the any-emoji source; a quick-set source and the unknown are ''", () => {
  assert.equal(reactionSet("gmail"), "any");
  assert.equal(reactionSet("slack"), "");
  assert.equal(reactionSet("nope"), "");
});

test("isSingleEmoji: a presentation emoji or a VS16'd symbol passes; bare symbols, words, trailing text and non-strings fail", () => {
  for (const ok of ["✅", "\u{1F44D}", "\u{1F389}", "➡️", "☀️", "\u{1F44D}\u{1F3FD}"]) assert.equal(isSingleEmoji(ok), true, ok);
  // Bare symbols, words, an emoji with trailing text, two emoji, and non-strings all fail.
  for (const no of ["→", "☀", "➡", "hi", "\u{1F600}hello", "\u{1F44D}\u{1F44D}", "", "  ", 5, null, undefined]) {
    assert.equal(isSingleEmoji(no), false, String(no));
  }
});

test("isSingleEmoji: with no Intl.Segmenter, the anchored pattern still passes one emoji and rejects trailing text", () => {
  const real = Intl.Segmenter;
  try {
    Intl.Segmenter = undefined; // force the fallback branch (gatehouse #151)
    assert.equal(isSingleEmoji("\u{1F44D}"), true);
    assert.equal(isSingleEmoji("➡️"), true);
    assert.equal(isSingleEmoji("\u{1F600}hello"), false); // trailing text refused by the end anchor, not Segmenter
    assert.equal(isSingleEmoji("\u{1F44D}\u{1F44D}"), false);
    assert.equal(isSingleEmoji("→"), false);
  } finally {
    Intl.Segmenter = real;
  }
});

test("thread card: a Messenger video is a still under a play badge that opens in Messenger, once (a2795 media)", () => {
  const was = global.currentThread;
  global.currentThread = { thread_id: "messenger:42", source: "messenger", e2ee: true, account: "", messages: [] };
  const card = renderMessageCard({ source: "messenger", from_name: "Sam", body_text: "One video attached",
    media: [{ kind: "video", url: "", title: "" }], photos: [{ id: "P1", url: "/api/media?id=P1" }] }, true, false);
  global.currentThread = was;
  const nodes = walkNodes(card);
  const tile = nodes.find((n) => n.tagName === "a" && /bento-msg__media--video/.test(n.className));
  assert.equal(tile.href, "https://www.messenger.com/e2ee/t/42/");
  assert.equal(tile.rel, "noopener noreferrer");
  assert.deepEqual(nodes.filter((n) => n.tagName === "img").map((n) => n.src), ["/api/media?id=P1"]); // not drawn twice
  assert.ok(walkNodes(tile).some((n) => n.icon === "video"));
  // The body is the tile alone: Messenger's "One video attached" line is not repeated above it.
  assert.equal(nodes.filter((n) => n.className === "bento-message__body").length, 0);
});

test("thread card: a chat message always renders expanded, keyed off the chat predicate not a source name (a2890)", () => {
  // Prime's chat-log spec: every chat bubble (Slack/Messages/Messenger/LinkedIn) opens expanded, even when the
  // render asks for collapsed -- only mail collapses older messages to a preview line. Keyed off
  // bentoIsChatSource so every chat mirror behaves the same, never a single source literal.
  for (const source of ["slack", "messages", "messenger", "linkedin"]) {
    const card = renderMessageCard({ source, from_name: "Bo", message_id: source + ":M1" }, false, false);
    assert.ok((card.className || "").indexOf("is-open") >= 0, source + ": chat card is expanded");
    assert.ok((card.className || "").indexOf("is-collapsed") < 0, source + ": chat card is not collapsed");
  }
  // A mail card still honours the caller: an older Gmail message asked collapsed stays collapsed.
  const gmail = renderMessageCard({ source: "gmail", from_name: "Al", from_address: "a@x.com", message_id: "gmail:M2" }, false, false);
  assert.ok((gmail.className || "").indexOf("is-collapsed") >= 0, "an older Gmail card stays collapsed");
});

test("thread card (Slack): React offers six emoji and Reply is live", () => {
  const card = renderMessageCard({ source: "slack", from_name: "Bob", message_id: "slack:1.2" }, true, false);
  for (const name of ["React", "Reply", "React \u{1F44D}", "React \u2764\uFE0F", "React \u2705"]) {
    const button = buttonNamed(card, name);
    assert.ok(button && !button.disabled, name);
  }
});

test("thread card (Slack): a picture is there once and opens its file; Scott's own line never says 'self' (a2922)", () => {
  const saved = global.selfIdent;
  global.selfIdent = { name: "Jordan Example", address: "" };
  const opens = "/api/attachment?id=slack%3A1.2&n=0";
  const card = renderMessageCard({ source: "slack", from_name: "", from_address: "self", message_id: "slack:1.2", files: [{ name: "notes.txt", url: "/n", link: "" }],
    photos: [{ id: "slack-F1", mime: "image/png", url: "/api/media?id=slack-F1", name: "cat.png", opens }] }, true, false);
  global.selfIdent = saved;
  const nodes = walkNodes(card);
  const withClass = (name) => nodes.filter((n) => (n.className || "").split(" ").includes(name));
  assert.deepEqual(withClass("bento-msg__file").map((n) => n.textContent), ["notes.txt"]);
  assert.deepEqual(withClass("bento-msg__photo").map((n) => n.alt), ["cat.png"]);
  assert.deepEqual(withClass("bento-msg__photolink").map((n) => n.href), [opens]);
  assert.deepEqual(withClass("bento-msg__name").map((n) => n.textContent), ["Jordan Example"]);
});

test("thread card: More is greyed with its reason on every source, since there is nothing behind it", () => {
  for (const source of ["gmail", "slack", "messenger", "messages", "linkedin"]) {
    const more = buttonNamed(renderMessageCard({ source, from_name: "Bob", message_id: source + ":M1" }, true, false),
      "More \u2014 Bento has no other actions for a single message");
    assert.ok(more && more.disabled && /no other actions/.test(more.title), source);
  }
});

test("thread card (Slack): reactions are one cluster that shows who reacted and never toggles (a2895)", () => {
  // The old per-emoji toggle pills are gone. Every reaction on a message now folds into ONE cluster tucked
  // over the card's corner: tapping it shows who reacted, it never adds or removes a reaction.
  const posts = [];
  const saved = global.postJSON;
  global.postJSON = (url, body) => { posts.push({ url, body }); return Promise.resolve({}); };
  try {
    const card = renderMessageCard({ source: "slack", from_name: "Bob", message_id: "slack:1.2", reactions: [
      { emoji: "\u2764\uFE0F", count: 2, mine: true }, { emoji: ":parrot:", count: 1 }] }, true, false);
    // No clickable toggle pills survive: the a2795 "Remove reaction"/"React <emoji>" affordances are gone.
    assert.equal(buttonNamed(card, "Remove reaction \u2764\uFE0F"), undefined);
    assert.equal(buttonNamed(card, "React :parrot:"), undefined);
    // One cluster button carries both emoji and the combined count, and says what a tap does.
    const cluster = buttonNamed(card, "Show who reacted");
    assert.ok(cluster, "the cluster is a single 'Show who reacted' button");
    assert.equal(cluster.getAttribute("aria-expanded"), "false");
    assert.deepEqual(
      walkNodes(cluster).filter((n) => (n.className || "").indexOf("bento-reaction__emoji") >= 0).map((n) => n.textContent),
      ["\u2764\uFE0F", ":parrot:"]);
    const count = walkNodes(cluster).find((n) => (n.className || "").indexOf("bento-reaction__count") >= 0);
    assert.equal(count.textContent, "3", "the cluster shows the combined count");
    // His own reaction tints the cluster, and the card is flagged for the corner placement.
    assert.ok((cluster.className || "").indexOf("is-mine") >= 0);
    assert.ok(card.classList.contains("has-reactions"));
    // Clicking the cluster toggles the who-reacted panel open and shut, and NEVER POSTs a reaction.
    const panel = walkNodes(card).find((n) => (n.className || "").indexOf("bento-reactdetail") >= 0);
    assert.equal(panel.hidden, true);
    cluster.click();
    assert.equal(panel.hidden, false);
    assert.equal(cluster.getAttribute("aria-expanded"), "true");
    cluster.click();
    assert.equal(panel.hidden, true);
    assert.equal(cluster.getAttribute("aria-expanded"), "false");
    assert.equal(posts.length, 0, "the cluster never sends a reaction");
  } finally {
    global.postJSON = saved;
  }
});

test("thread card: the who-reacted panel names reactors where the source declares them, counts elsewhere (a2875/a2895)", () => {
  const rows = (card) => walkNodes(card).filter((n) => (n.className || "") === "bento-reactdetail__row");
  const who = (row) => walkNodes(row).find((n) => (n.className || "").indexOf("bento-reactdetail__who") >= 0).textContent;
  const emoji = (row) => walkNodes(row).find((n) => (n.className || "").indexOf("bento-reactdetail__emoji") >= 0).textContent;

  // Slack declares reaction_reactors: the panel a tap opens names who reacted (the #174 names, kept).
  const slack = renderMessageCard({ source: "slack", from_name: "Bob", message_id: "slack:9.9", reactions: [
    { emoji: ":parrot:", count: 2, reactors: ["Alice", "Bob"] }] }, true, false);
  const slackRows = rows(slack);
  assert.equal(slackRows.length, 1);
  assert.equal(emoji(slackRows[0]), ":parrot:");
  assert.equal(who(slackRows[0]), "Alice and Bob");

  // A source that does not declare reaction_reactors (all five shipped sources do since a2878): the panel
  // falls back to a count, never a name.
  const sms = renderMessageCard({ source: "nosuchsource", from_name: "Jo", message_id: "messages:c_x", reactions: [
    { emoji: "\u{1F389}", count: 3, reactors: ["Alice"] }] }, true, false);
  assert.equal(who(rows(sms)[0]), "3 people", "no reactor names where the source doesn't declare them");

  // Your own solo reaction with no reactor list reads "You".
  const mine = renderMessageCard({ source: "messages", from_name: "Jo", message_id: "messages:c_y", reactions: [
    { emoji: "\u{1F44D}", count: 1, mine: true }] }, true, false);
  assert.equal(who(rows(mine)[0]), "You");
});

test("thread card (LinkedIn): a real bubble offers the LinkedIn reaction set and a live Reply (a2820)", () => {
  global.currentThread = { thread_id: "linkedin:2-abc", source: "linkedin", account: "", messages: [{ source: "linkedin" }] };
  const card = renderMessageCard({ source: "linkedin", from_name: "Ned", message_id: "linkedin:M2-abc_m1" }, true, false);
  // The picker offers exactly the server's LINKEDIN_REACTIONS (bare U+2764), and Reply is live, not greyed.
  for (const name of ["React", "Reply", "React \u{1F44D}", "React \u2764", "React \u{1F44F}", "React \u{1F60A}"]) {
    const button = buttonNamed(card, name);
    assert.ok(button && !button.disabled, name);
  }
  assert.equal(buttonNamed(card, "React (coming soon)"), undefined, "the react picker is live, not the inert icon");
});

test("thread card (LinkedIn): a list-PREVIEW row greys React and Reply with a 'preview only' why (a2820)", () => {
  global.currentThread = { thread_id: "linkedin:2-abc", source: "linkedin", account: "", messages: [{ source: "linkedin" }] };
  const card = renderMessageCard({ source: "linkedin", from_name: "Ned", message_id: "linkedin:L2-abc_h1" }, true, false);
  const react = buttonNamed(card, "React — " + controlReason("linkedin", "react", "linkedin:L2-abc_h1"));
  assert.ok(react && react.disabled, "React greyed with the preview-only reason on a list row");
  const reply = buttonNamed(card, "Reply — " + controlReason("linkedin", "reply", "linkedin:L2-abc_h1"));
  assert.ok(reply && reply.disabled, "Reply greyed with the box-below reason on a list row");
});

test("thread card (LinkedIn): picking his own emoji in the React menu POSTs a removal to the SHARED react endpoint (a2820/a2895)", () => {
  // The cluster no longer removes a reaction; that is the React menu's job now. Picking the emoji he already
  // reacted with toggles it OFF through the shared endpoint, the linkedin: prefix stripped.
  const posts = [];
  const saved = {
    post: global.postJSON, ct: global.currentThread, toast: global.showToast,
    dc: global.detailContent, vm: global.viewMode,
    add: global.bentoAddReaction, rm: global.bentoRemoveReaction, mine: global.bentoReactionIsMine,
  };
  global.postJSON = (url, body) => { posts.push({ url, body }); return Promise.resolve({}); };
  global.showToast = () => null;
  // sendReaction redraws the thread before POSTing; with no messages that returns at once.
  global.detailContent = makeNode("div");
  global.viewMode = "full";
  global.bentoAddReaction = addReaction;
  global.bentoRemoveReaction = removeReaction;
  global.bentoReactionIsMine = reactionIsMine;
  global.currentThread = { thread_id: "linkedin:2-abc", source: "linkedin", account: "", messages: [] };
  try {
    const card = renderMessageCard(
      { source: "linkedin", from_name: "Ned", message_id: "linkedin:M2-abc_m3", reactions: [{ emoji: "\u{1F44D}", count: 1, mine: true }] },
      true, false);
    // The cluster is a who-reacted button, not a removal toggle.
    assert.equal(buttonNamed(card, "Remove reaction \u{1F44D}"), undefined, "the cluster is not a removal toggle");
    const item = buttonNamed(card, "React \u{1F44D}");
    assert.ok(item, "the React menu offers the emoji he already reacted with");
    item.click();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, "/api/messenger/react", "LinkedIn reacts through the shared endpoint, not a LinkedIn-only one");
    assert.equal(posts[0].body.source_message_id, "M2-abc_m3", "the linkedin: prefix is stripped");
    assert.equal(posts[0].body.remove, true, "picking his own emoji removes it");
  } finally {
    global.postJSON = saved.post; global.currentThread = saved.ct;
    global.detailContent = saved.dc; global.viewMode = saved.vm;
    global.showToast = saved.toast; global.bentoAddReaction = saved.add; global.bentoRemoveReaction = saved.rm;
    global.bentoReactionIsMine = saved.mine;
  }
});

test("thread card (Slack): picking a quick emoji in the React menu POSTs an add to the shared react endpoint (a2895)", () => {
  // The add/change path for a quick-set source: picking an emoji he has NOT reacted with POSTs an add.
  const posts = [];
  const saved = {
    post: global.postJSON, ct: global.currentThread, toast: global.showToast,
    dc: global.detailContent, vm: global.viewMode,
    add: global.bentoAddReaction, rm: global.bentoRemoveReaction, mine: global.bentoReactionIsMine,
  };
  global.postJSON = (url, body) => { posts.push({ url, body }); return Promise.resolve({}); };
  global.showToast = () => null;
  global.detailContent = makeNode("div");
  global.viewMode = "full";
  global.bentoAddReaction = addReaction;
  global.bentoRemoveReaction = removeReaction;
  global.bentoReactionIsMine = reactionIsMine;
  global.currentThread = { thread_id: "slack:1.2", source: "slack", account: "", messages: [] };
  try {
    const card = renderMessageCard({ source: "slack", from_name: "Bob", message_id: "slack:1.2" }, true, false);
    const item = buttonNamed(card, "React ✅"); // ✅, one of Slack's quick six
    assert.ok(item, "the React menu offers the Slack quick set");
    item.click();
    assert.deepEqual(posts.map((p) => [p.url, p.body.source_message_id, p.body.emoji, p.body.remove]),
      [["/api/messenger/react", "1.2", "✅", false]]);
  } finally {
    global.postJSON = saved.post; global.currentThread = saved.ct;
    global.detailContent = saved.dc; global.viewMode = saved.vm;
    global.showToast = saved.toast; global.bentoAddReaction = saved.add; global.bentoRemoveReaction = saved.rm;
    global.bentoReactionIsMine = saved.mine;
  }
});

test("bindLongPressReact: a 500ms touch-hold opens the React menu; a move cancels it so scrolling never reacts (a2895)", () => {
  // A touchstart on the card body (not a button) that is held for 500ms opens the React menu, the phone's way
  // to react. A touchmove before then cancels it, so a scroll that begins on a message never reacts.
  const pickerMenu = (card) => {
    const wrap = walkNodes(card).find((n) => (n.className || "").indexOf("bento-msg__react") >= 0);
    return wrap && wrap.children.find((c) => (c.className || "").indexOf("bento-overflow__menu") >= 0);
  };
  const touch = (target) => ({ touches: [{}], target, stopPropagation() {}, preventDefault() {} });
  const bodyTarget = { closest: () => null }; // a touch that did not land on a button/link/input

  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    // Held long enough: the menu opens.
    const held = renderMessageCard({ source: "slack", from_name: "Bob", message_id: "slack:7.7" }, true, false);
    assert.equal(pickerMenu(held).hidden, true, "the React menu starts closed");
    held._listeners.touchstart(touch(bodyTarget));
    mock.timers.tick(500); // the long-press fires
    mock.timers.tick(1);   // bentoOpen's deferred open() runs
    assert.equal(pickerMenu(held).hidden, false, "a 500ms hold opens the React menu");

    // A move before the hold completes cancels it: scrolling never reacts.
    const scrolled = renderMessageCard({ source: "slack", from_name: "Bob", message_id: "slack:8.8" }, true, false);
    scrolled._listeners.touchstart(touch(bodyTarget));
    scrolled._listeners.touchmove(touch(bodyTarget));
    mock.timers.tick(600);
    assert.equal(pickerMenu(scrolled).hidden, true, "a move cancels the long press, so a scroll never opens React");

    // A touch that lands on a control (a button) is ignored outright.
    const onButton = renderMessageCard({ source: "slack", from_name: "Bob", message_id: "slack:9.9" }, true, false);
    onButton._listeners.touchstart(touch({ closest: () => ({}) }));
    mock.timers.tick(600);
    assert.equal(pickerMenu(onButton).hidden, true, "a long press that starts on a control does not open React");
  } finally {
    mock.timers.reset();
  }
});

test("markThreadReadOnOpen: opening marks Slack and Messenger read, but never LinkedIn (a2820, a2859)", () => {
  // a2859: opening a Messenger chat now marks it read, like Slack and Gmail. The server keeps that read
  // Bento-local (no "Seen") unless the Messenger read mirror is on, so the "no Seen on a mere open" protection
  // holds for the mirror-off default. LinkedIn stays excluded: its read always goes live to the source.
  const saved = { all: global.allThreads, sr: global.searchResults, nav: global.nav, side: global.renderSidebar, view: global.applyCurrentView, fetch: global.fetch };
  const posts = [];
  global.renderSidebar = () => null;
  global.applyCurrentView = () => null;
  global.nav = { accounts: [] };
  global.fetch = (url, opts) => { posts.push({ url, body: JSON.parse(opts.body) }); return Promise.resolve({ ok: true }); };
  try {
    global.allThreads = ["slack", "linkedin", "messenger"].map((source) =>
      ({ thread_id: source + ":1", source, unread: true, account: "" }));
    // A Messenger chat opened from search also has a copy in searchResults; both copies must un-read, or the
    // toolbar (which reads the search copy first) keeps offering Mark read on an already-read chat (a2859).
    global.searchResults = [{ thread_id: "messenger:1", source: "messenger", unread: true, account: "" }];
    global.allThreads.forEach((t) => markThreadReadOnOpen(t.thread_id));
    assert.deepEqual(global.allThreads.map((t) => t.unread), [false, true, false]);
    assert.equal(global.searchResults[0].unread, false, "the search-results copy un-reads too");
    assert.deepEqual(posts.map((p) => p.body), [
      { action: "read", thread_ids: ["slack:1"] },
      { action: "read", thread_ids: ["messenger:1"] },
    ]);
  } finally {
    global.allThreads = saved.all; global.searchResults = saved.sr; global.nav = saved.nav; global.renderSidebar = saved.side;
    global.applyCurrentView = saved.view; global.fetch = saved.fetch;
  }
});

test("thread toolbar (Slack): Mark unread is greyed with its reason on a channel, live on a DM", () => {
  const unreadIn = (chip) => {
    global.currentThread = { thread_id: "slack:x", source: "slack", chip, messages: [{ source: "slack", chip }] };
    return messageToolbar();
  };
  const greyed = buttonNamed(unreadIn("#general"),
    "Mark unread — Slack only reports read state for DMs and group DMs, so Bento can't mark a channel unread");
  assert.ok(greyed && greyed.disabled);
  global.allThreads = [{ thread_id: "slack:x", unread: true }];
  assert.ok(buttonNamed(unreadIn("#general"), greyed.getAttribute("aria-label")).disabled, "an unread channel too");
  global.allThreads = [];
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
    { source: "slack", from_name: "Bob", recipients: { to: [{ name: "Jparrish", address: "U123" }] } },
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

test("thread card (Slack): a file Bento has opens here, and one it hasn't opens in Slack", () => {
  const link = "https://acme.slack.com/files/U1/F2/big.zip";
  const files = [{ name: "notes.txt", url: "/api/attachment?id=slack%3A1.2&n=0", link: "https://acme.slack.com/files/U1/F1/notes.txt" },
    { name: "big.zip", url: "", link }, { name: "gone.bin", url: "", link: "" }];
  const card = renderMessageCard({ source: "slack", from_name: "Bo", message_id: "slack:1.2", files }, true, false);
  const shown = [];
  (function walk(n) { (n.childNodes || n.children || []).forEach((c) => { if (c.className === "bento-msg__file") shown.push(c); walk(c); }); })(card);
  assert.deepEqual(shown.map((n) => [n.textContent, n.href]), [["notes.txt", files[0].url],
    ["big.zip (opens in Slack)", link], ["gone.bin (too big for Bento; open in Slack)", ""]]);
});

test("thread card (Messenger): a file is one tile named for it, opening here, in place of its line (a2936)", () => {
  const files = [{ name: "plan.txt", url: "/api/attachment?id=messenger%3AM42_a&n=0", link: "" }];
  const card = renderMessageCard({ source: "messenger", from_name: "Pat", body_text: "One file attached, named plan.txt",
    media: [{ kind: "file", url: "", title: "plan.txt" }], files }, true, false);
  const tiles = nodesWithClass(card, "bento-msg__media--file");
  assert.deepEqual(tiles.map((n) => n.href), [files[0].url]);
  assert.deepEqual(nodesWithClass(card, "bento-msg__media-label").map((n) => n.textContent), ["plan.txt"]);
  assert.deepEqual([nodesWithClass(card, "bento-msg__file").length, nodesWithClass(card, "bento-message__body").length], [0, 0]);
});

test("thread card (LinkedIn): a file is listed once, opening here or in LinkedIn, in place of its line (a2924)", () => {
  const saved = global.currentThread;
  global.currentThread = { thread_id: "linkedin:2-abc", source: "linkedin", account: "linkedin", messages: [] };
  const show = (body_text, files) => {
    const nodes = walkNodes(renderMessageCard({ source: "linkedin", from_name: "Ann", message_id: "linkedin:M1", body_text, snippet: body_text, files }, true, false));
    const named = (c) => nodes.filter((n) => String(n.className).split(" ").includes(c));
    return [named("bento-message__body").length, named("bento-msg__file").map((n) => [n.textContent, n.href])];
  };
  const held = { name: "plan.pdf", url: "/api/attachment?id=linkedin%3AM1&n=0", link: "" };
  const there = "https://www.linkedin.com/messaging/thread/2-abc/";
  try {
    assert.deepEqual(show("[File: plan.pdf]", [held]), [0, [["plan.pdf", held.url]]]);
    assert.deepEqual(show("Look\n[File: plan.pdf]", [{ ...held, url: "" }]), [1, [["plan.pdf (opens in LinkedIn)", there]]]);
    assert.deepEqual(show("[File: plan.pdf]", []), [1, []]); // stored before Bento kept files: its line is all there is
  } finally { global.currentThread = saved; }
  const both = photoLines({ source: "linkedin", body_text: "Look\n[Photo]\n[File: a.pdf]", files: [held], photos: [] });
  assert.deepEqual([both.message.body_text, both.missing], ["Look", 1]);
  assert.deepEqual(photoLines(null), { message: null, missing: 0 });
});

test("thread card (Google Messages): a file is listed once with its size, in place of its line (a2982)", () => {
  const show = (body_text, files) => {
    const nodes = walkNodes(renderMessageCard({ source: "messages", from_name: "Ann", message_id: "messages:M1", body_text, snippet: body_text, files }, true, false));
    const named = (c) => nodes.filter((n) => String(n.className).split(" ").includes(c));
    return [named("bento-message__body").length, named("bento-msg__file").map((n) => [n.textContent, n.href])];
  };
  const held = { name: "plan.txt", url: "/api/attachment?id=messages%3AM1&n=0", link: "", size: "53 B" };
  assert.deepEqual(show("[File: plan.txt]", [held]), [0, [["plan.txt (53 B)", held.url]]]);
  assert.deepEqual(show("Look\n[File: plan.txt]", [{ ...held, url: "" }]), [1, [["plan.txt (53 B): open Google Messages to get it", ""]]]);
  assert.deepEqual(show("File", []), [1, []]); // stored before files were named
  assert.equal(photoLines({ source: "messages", body_text: "[Photo]", files: [held] }).missing, 0); // somebody's own words
});

test("thread card (Gmail): React is greyed with the reason once a reaction has been sent (a2924)", () => {
  const reason = "Gmail can't remove a sent reaction";
  const card = renderMessageCard({ source: "gmail", from_name: "Alice", from_address: "a@example.com", message_id: "gmail:M1", react_refusal: reason }, true, false);
  assert.equal(buttonNamed(card, "React — " + reason).disabled, true);
  assert.equal(buttonNamed(card, "React"), undefined);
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

test("thread toolbar (Messenger): Open in Messenger goes to the archive for an archived encrypted chat (a3048)", () => {
  const was = { open: global.window.open, thread: global.currentThread };
  const opened = [];
  global.window.open = (url) => opened.push(url);
  try {
    for (const archived of [true, false]) {
      global.currentThread = { thread_id: "messenger:42", source: "messenger", account: "", e2ee: true, archived, messages: [] };
      buttonNamed(messageToolbar(), "Open in Messenger").click();
    }
  } finally {
    global.window.open = was.open;
    global.currentThread = was.thread;
  }
  assert.deepEqual(opened, ["https://www.messenger.com/archived/t/42/", "https://www.messenger.com/e2ee/t/42/"]);
});

test("thread toolbar (Messenger non-e2ee): Report spam is greyed with the encrypted-only reason, both paths", () => {
  global.currentThread = { thread_id: "messenger:t1", source: "messenger", account: "", e2ee: false, messages: [{ source: "messenger" }] };
  const toolbar = messageToolbar();
  // A non-e2ee Messenger chat can't be reported, so it greys with ITS reason on both the inline secondary
  // button and the narrow-screen overflow item -- never hidden.
  const spams = allButtons(toolbar).filter(
    (b) => b.getAttribute("aria-label") === "Report spam — Messenger only takes spam reports on encrypted chats"
  );
  assert.ok(spams.length >= 2, "Report spam is greyed on both the inline and overflow paths");
  assert.ok(spams.every((b) => b.disabled), "every greyed Report spam button is disabled");
});

test("thread toolbar: Move to Inbox shows for Gmail and every chat source, only in the Archived and Trash views", () => {
  const offered = (source) => {
    global.currentThread = { thread_id: source + ":t9", source: source, account: "", messages: [{ source: source }] };
    return !!buttonNamed(messageToolbar(), "Move to Inbox");
  };
  const sources = ["gmail", "slack", "messages", "messenger", "linkedin"];
  assert.deepEqual(sources.map(offered), [false, false, false, false, false]);
  for (const view of ["isArchivedView", "isTrashView"]) {
    global[view] = () => true;
    try {
      assert.deepEqual(sources.map(offered), [true, true, true, true, true], view);
    } finally {
      global[view] = () => false;
    }
  }
});

test("thread toolbar (Messenger e2ee): Report spam is a real, enabled action", () => {
  global.currentThread = { thread_id: "messenger:t2", source: "messenger", account: "", e2ee: true, messages: [{ source: "messenger" }] };
  const spam = buttonNamed(messageToolbar(), "Report spam");
  assert.ok(spam && !spam.disabled, "Report spam is enabled for an e2ee Messenger chat");
});

test("thread toolbar (Slack): Report spam is greyed with the declared Slack reason", () => {
  global.currentThread = { thread_id: "slack:c1", source: "slack", account: "", messages: [{ source: "slack" }] };
  const spams = allButtons(messageToolbar()).filter(
    (b) => b.getAttribute("aria-label") === "Report spam — Slack has no report-spam"
  );
  assert.ok(spams.length >= 2 && spams.every((b) => b.disabled), "greyed with the declared Slack reason on both paths");
});

test("thread toolbar (LinkedIn): Open in LinkedIn is a real link-out; Report spam is greyed with the LinkedIn reason", () => {
  global.currentThread = { thread_id: "linkedin:2-abc==", source: "linkedin", account: "", messages: [{ source: "linkedin" }] };
  const toolbar = messageToolbar();
  // LinkedIn threads have a real web link (/messaging/thread/<id>/), so Open in LinkedIn is enabled, not greyed.
  const openLi = buttonNamed(toolbar, "Open in LinkedIn");
  assert.ok(openLi && !openLi.disabled, "Open in LinkedIn is an enabled link-out for a LinkedIn thread");
  // Report spam is greyed (LinkedIn has its own Report / Block), never live, on both the inline and overflow paths.
  const spams = allButtons(toolbar).filter(
    (b) => b.getAttribute("aria-label") === "Report spam — LinkedIn's own Report/Block is the path"
  );
  assert.ok(spams.length >= 2 && spams.every((b) => b.disabled), "greyed with the LinkedIn Report/Block reason on both paths");
  // Labels and Move to are live Bento-local actions on LinkedIn now (a2852), not greyed.
  const labels = buttonNamed(toolbar, "Labels");
  assert.ok(labels && !labels.disabled, "Labels is a live Bento-local action on LinkedIn");
  const moveTo = buttonNamed(toolbar, "Move to");
  assert.ok(moveTo && !moveTo.disabled, "Move to is a live Bento-local action on LinkedIn");
  // Delete reads "Delete chat" (irreversible, confirm-gated), not the plain reversible trash.
  assert.ok(buttonNamed(toolbar, "Delete chat"), "Delete is the irreversible Delete chat on LinkedIn");
});

test("thread toolbar (Google Messages): what can't be done is greyed, and says why", () => {
  global.currentThread = { thread_id: "messages:c1", source: "messages", account: "", messages: [{ source: "messages" }] };
  const spam = allButtons(messageToolbar()).filter((b) => (b.getAttribute("aria-label") || "").startsWith("Report spam — "));
  assert.ok(spam.length >= 2 && spam.every((b) => b.disabled && /Google Messages has no report-spam/.test(b.getAttribute("aria-label"))));
  // Bento's own labels work on a text, so these stay.
  for (const label of ["Move to", "Labels"]) assert.ok(!buttonNamed(messageToolbar(), label).disabled, label);
});

test("thread toolbar: no Mute or Unmute, on any source", () => {
  for (const source of ["messenger", "gmail", "slack"]) {
    global.currentThread = { thread_id: source + ":t1", source, messages: [{ source }] };
    assert.deepEqual(allButtons(messageToolbar()).filter((b) => /mute/i.test(b.getAttribute("aria-label") || "")), []);
  }
});

// M24/M25: Delete chat / Report spam on Messenger go through an IN-PAGE confirm modal (never window.confirm,
// which blocks the Chrome automation). Only the modal's red confirm button arms the action (confirmLive ->
// confirm_live in the POST), lifting the global dry-run for just that one chat.
function withArmingStubs(run) {
  const saved = {
    appSettings: global.appSettings, doThreadAction: global.doThreadAction,
    exitThread: global.exitThread, currentThread: global.currentThread,
  };
  const calls = [];
  global.doThreadAction = function (verb, ids, value, opts) { calls.push({ verb: verb, ids: ids, opts: opts || {} }); };
  global.exitThread = function () { return null; }; // closing the thread view is irrelevant to the assertion
  try { run(calls); } finally {
    global.appSettings = saved.appSettings; global.doThreadAction = saved.doThreadAction;
    global.exitThread = saved.exitThread; global.currentThread = saved.currentThread;
  }
}

test("thread toolbar: one button offers Mark read on an unread thread and Mark unread on a read one (a2795)", () => {
  withArmingStubs(function (calls) {
    const open = (unread) => {
      global.currentThread = { thread_id: "messenger:t9", source: "messenger", unread, messages: [{ source: "messenger" }] };
      const named = allButtons(messageToolbar()).map((b) => b.getAttribute("aria-label")).filter((n) => /^Mark /.test(n || ""));
      assert.equal(named.length, 1, "one button, never both");
      return buttonNamed(messageToolbar(), named[0]);
    };
    const press = (unread) => { open(unread).click(); return calls.pop(); };
    // Opened from outside the loaded list: the thread's own copy decides.
    assert.deepEqual([press(true).verb, press(false).verb], ["read", "unread"]);
    assert.equal(open(true).getAttribute("aria-label"), "Mark read");
    // The list row changes on the click, so it wins over a copy fetched before it, in either list.
    for (const list of ["allThreads", "searchResults"]) {
      global[list] = [{ thread_id: "messenger:t9", unread: true }];
      assert.deepEqual(press(false), { verb: "read", ids: ["messenger:t9"], opts: {} }, list);
      global[list][0].unread = false;
      assert.equal(press(true).verb, "unread", list);
      global[list] = [];
    }
  });
});

test("thread toolbar (Messenger): Delete chat opens an in-page confirm; its red button arms the live action", () => {
  withArmingStubs(function (calls) {
    global.appSettings = { messenger_mirror: { enabled: true } }; // mirror on -> the real "Delete chat"
    global.currentThread = { thread_id: "messenger:t5", source: "messenger", title: "Pat", e2ee: true, messages: [{ source: "messenger" }] };
    buttonNamed(messageToolbar(), "Delete chat").click();
    assert.equal(calls.length, 0, "nothing happens until the modal is confirmed (not a native confirm)");
    const modal = document.getElementById("bento-confirm");
    assert.ok(modal, "an in-page confirm modal opened");
    const body = walkNodes(modal).find((n) => (n.className || "") === "bento-confirm__body");
    assert.match(body.textContent, /Delete chat with Pat in Messenger/); // names the conversation
    buttonByClass(modal, "pf-m-danger").click(); // the red confirm
    assert.equal(calls.length, 1);
    assert.equal(calls[0].verb, "delete");
    assert.deepEqual(calls[0].ids, ["messenger:t5"]);
    assert.equal(calls[0].opts.confirmLive, true); // armed
    assert.equal(document.getElementById("bento-confirm"), null); // modal closed after confirming
  });
});

test("thread toolbar (Messenger): Cancel on the confirm modal does nothing and closes it", () => {
  withArmingStubs(function (calls) {
    global.appSettings = { messenger_mirror: { enabled: true } };
    global.currentThread = { thread_id: "messenger:t8", source: "messenger", title: "Sam", e2ee: true, messages: [{ source: "messenger" }] };
    buttonNamed(messageToolbar(), "Delete chat").click();
    buttonByClass(document.getElementById("bento-confirm"), "pf-m-secondary").click(); // Cancel
    assert.equal(calls.length, 0, "Cancel never acts");
    assert.equal(document.getElementById("bento-confirm"), null); // and closes the modal
  });
});

test("thread toolbar (Messenger e2ee): Report spam's confirm names the chat and arms the live action", () => {
  withArmingStubs(function (calls) {
    global.appSettings = { messenger_mirror: { enabled: true } };
    global.currentThread = { thread_id: "messenger:t6", source: "messenger", title: "Sam", e2ee: true, messages: [{ source: "messenger" }] };
    buttonNamed(messageToolbar(), "Report spam").click();
    const modal = document.getElementById("bento-confirm");
    assert.ok(modal);
    const body = walkNodes(modal).find((n) => (n.className || "") === "bento-confirm__body");
    assert.match(body.textContent, /Report Sam as spam to Meta/);
    buttonByClass(modal, "pf-m-danger").click();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].verb, "spam");
    assert.equal(calls[0].opts.confirmLive, true); // armed
  });
});

test("thread toolbar (Gmail): Delete is Bento-local trash -- no modal, never armed live", () => {
  withArmingStubs(function (calls) {
    global.appSettings = { messenger_mirror: { enabled: true } };
    global.currentThread = { thread_id: "gmail:g5", source: "gmail", account: "me@x.com", messages: [{ source: "gmail" }] };
    buttonNamed(messageToolbar(), "Delete").click();
    assert.equal(document.getElementById("bento-confirm"), null); // reversible: no confirm modal
    assert.equal(calls.length, 1);
    assert.equal(calls[0].verb, "trash");
    assert.ok(!calls[0].opts.confirmLive); // not an armed live mirror
  });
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

test("addReaction: on Slack a pick replaces what Bento can pick, not one he put on there", () => {
  const his = [{ emoji: "\u{1F440}", count: 1, mine: true }, { emoji: ":party-parrot:", count: 1, mine: true }];
  assert.deepEqual(addReaction(his, "\u2705", ["\u{1F440}", "\u2705"]),
    [{ emoji: ":party-parrot:", count: 1, mine: true }, { emoji: "\u2705", count: 1, mine: true }]);
});

test("slackThreadUrl: the web client's own address, not a message link that stops at the app launcher (a2908)", () => {
  const link = "https://example.slack.com/archives/C0CHAN99/p1735241234001200";
  const slack = (account, id, permalink) => ({ source: "slack", account, thread_id: "slack:" + id, messages: [{ source: "slack", permalink: permalink || "" }] });
  assert.equal(slackThreadUrl(slack("T0TEAM01", "D0SELF")), "https://app.slack.com/client/T0TEAM01/D0SELF"); // needs no message link
  assert.equal(slackThreadUrl(slack("E0GRID01", "C0GROUP1", link)), "https://app.slack.com/client/E0GRID01/C0GROUP1");
  assert.equal(slackThreadUrl(slack("E0GRID01", "1735240000.000100", link)),
    "https://app.slack.com/client/E0GRID01/C0CHAN99/thread/C0CHAN99-1735240000.000100");
  // No workspace id, or no conversation to name: the link is all there is.
  assert.equal(slackThreadUrl(slack("workspace", "D0SELF", link)), link);
  assert.equal(slackThreadUrl(slack("T0TEAM01", "derived:abc", link)), link);
  assert.equal(slackThreadUrl(slack("T0TEAM01", "1735240000.000100")), "");
  assert.equal(slackThreadUrl({ source: "gmail", account: "T0TEAM01", thread_id: "gmail:1", messages: [{ source: "gmail" }] }), "");
  assert.equal(slackThreadUrl(null), "");
});

test("heldLines: the open conversation's own, each naming the service, what waits and why", () => {
  const held = [
    { action: "react", thread_id: "slack:D1", emoji: "\u{1F389}", reason: "no answer from the Slack tab" },
    { action: "unread", thread_id: "slack:D1", emoji: "", reason: "waiting: Slack only shows a conversation as unread once another one is open" },
    { action: "archive", thread_id: "slack:D1", emoji: "", reason: "" },
    { action: "read", thread_id: "slack:D2", emoji: "", reason: "" },
  ];
  assert.deepEqual(heldLines(held, "slack:D1", "Slack"), [
    "Waiting for Slack: your \u{1F389} reaction. No answer from the Slack tab.",
    "Waiting for Slack: marking this unread. Slack only shows a conversation as unread once another one is open.",
    "Waiting for Slack: archiving this. Open Slack in Chrome and it goes out.",
  ]);
  assert.deepEqual(heldLines(undefined, "slack:D1", "Slack"), []);
});

test("heldLines: the same change waiting twice is one line, with the reason if either has one (a3023)", () => {
  const read = (id, reason) => ({ id, action: "read", thread_id: "messages:c", emoji: "", reason });
  const tried = "Waiting for Google Messages: marking this read. The list wasn't ready.";
  for (const held of [[read(1, "the list wasn't ready"), read(2, "")], [read(1, ""), read(2, "the list wasn't ready")]]) {
    assert.deepEqual(heldLines(held, "messages:c", "Google Messages"), [tried]);
  }
  const reacts = ["\u{1F389}", "\u{1F44D}"].map((emoji) => ({ action: "react", thread_id: "messages:c", emoji, reason: "" }));
  assert.equal(heldLines(reacts, "messages:c", "Google Messages").length, 2); // two reactions are two changes
});

test("addReaction: marks the emoji mine and replaces my previous reaction (one per person), never mutates (a2795 C02)", () => {
  // A brand-new emoji becomes mine at count 1; an existing OTHERS' pill is left as it is.
  const base = [{ emoji: "👍", count: 2 }];
  // LinkedIn's page writes his heart with U+FE0F, and Bento's menu without: one and the same (a2915).
  const heart = [{ emoji: "❤\ufe0f", count: 1, mine: true }];
  assert.deepEqual([addReaction(heart, "❤"), removeReaction(heart, "❤"), reactionIsMine(heart, "❤")], [heart, [], true]);
  assert.deepEqual(addReaction(heart, "👍", ["👍", "❤"]), [{ emoji: "👍", count: 1, mine: true }]);
  const added = addReaction(base, "❤");
  assert.deepEqual(added, [{ emoji: "👍", count: 2 }, { emoji: "❤", count: 1, mine: true }]);
  assert.deepEqual(base, [{ emoji: "👍", count: 2 }]); // input untouched
  // Joining an emoji others already left: bump its count and mark it mine.
  assert.deepEqual(addReaction([{ emoji: "👍", count: 2 }], "👍"), [{ emoji: "👍", count: 3, mine: true }]);
  // Messenger allows one reaction per person: a NEW reaction replaces my previous -- dropping the old pill
  // when I was its only reactor, decrementing it when others also had it.
  assert.deepEqual(addReaction([{ emoji: "😆", count: 1, mine: true }], "👍"),
    [{ emoji: "👍", count: 1, mine: true }]);
  assert.deepEqual(addReaction([{ emoji: "😆", count: 2, mine: true }], "👍"),
    [{ emoji: "😆", count: 1 }, { emoji: "👍", count: 1, mine: true }]);
  // Defensive: no list / no emoji.
  assert.deepEqual(addReaction(null, "👍"), [{ emoji: "👍", count: 1, mine: true }]);
  assert.deepEqual(addReaction([{ emoji: "😮", count: 1 }], ""), [{ emoji: "😮", count: 1 }]);
});

test("removeReaction: decrements my reaction and drops my ownership, keeps a shared pill, never mutates (batch 10/C02)", () => {
  // Shared pill (count 2 incl. me): removing mine leaves count 1, no longer mine, and keeps the pill.
  const base = [{ emoji: "👍", count: 2, mine: true }, { emoji: "❤", count: 1 }];
  const removed = removeReaction(base, "👍");
  assert.deepEqual(removed, [{ emoji: "👍", count: 1 }, { emoji: "❤", count: 1 }]);
  assert.deepEqual(base, [{ emoji: "👍", count: 2, mine: true }, { emoji: "❤", count: 1 }]); // input untouched
  // My own solo pill -> dropped entirely.
  assert.deepEqual(removeReaction([{ emoji: "👍", count: 1, mine: true }], "👍"), []);
  // Not present -> unchanged; no list / no emoji is safe.
  assert.deepEqual(removeReaction(base, "😮"), [{ emoji: "👍", count: 2, mine: true }, { emoji: "❤", count: 1 }]);
  assert.deepEqual(removeReaction(null, "👍"), []);
  assert.deepEqual(removeReaction(base, ""), [{ emoji: "👍", count: 2, mine: true }, { emoji: "❤", count: 1 }]);
});

test("reactionIsMine: only an own-flagged reaction is a removal; a scraped aggregate pill is not (batch 12)", () => {
  // Clicking an emoji Scott himself reacted with (mine) toggles off; clicking someone else's aggregate adds.
  assert.equal(reactionIsMine([{ emoji: "👍", count: 1, mine: true }], "👍"), true);
  assert.equal(reactionIsMine([{ emoji: "👍", count: 3 }], "👍"), false); // aggregate, not his -> add, not remove
  assert.equal(reactionIsMine([{ emoji: "❤", count: 1, mine: true }], "👍"), false); // different emoji
  assert.equal(reactionIsMine(null, "👍"), false);
  assert.equal(reactionIsMine([{ emoji: "👍", count: 1, mine: true }], ""), false);
});

// a2795 phone 3-way bug: a cached thread detail carried messages from OTHER threads (a pre-fix server had
// mis-grouped them and the cache never dropped them), so the reader showed one thread's title, a second
// thread's newest-message subtitle, and a third thread's message cards. detailOwnMessages keeps only the
// messages whose own id names this thread, so the header, subtitle and cards can't come from three threads.

test("detailOwnMessages: drops a foreign Messenger message, keeps the thread's own and the underivable", () => {
  const detail = {
    thread_id: "messenger:1000000000000003",
    source: "messenger",
    messages: [
      { message_id: "messenger:M1000000000000005_rtwb1j" },   // foreign (another chat) -> dropped (the cards)
      { message_id: "messenger:M1000000000000003_own1" },      // this thread -> kept
      { message_id: "messenger:M1000000000000004_jivt7n" },    // foreign (another chat) -> dropped (the subtitle)
      { message_id: "messenger:L1000000000000003" },           // this thread's list row -> kept
    ],
  };
  const own = detailOwnMessages(detail);
  assert.deepEqual(own.map(function (m) { return m.message_id; }),
    ["messenger:M1000000000000003_own1", "messenger:L1000000000000003"]);
});

test("detailOwnMessages: an explicit per-message thread_id is honoured over the id derivation", () => {
  const detail = { thread_id: "messenger:9", messages: [
    { message_id: "messenger:M1_x", thread_id: "messenger:9" },   // explicitly this thread -> kept
    { message_id: "messenger:M9_y", thread_id: "messenger:8" },   // explicitly another -> dropped
  ] };
  assert.deepEqual(detailOwnMessages(detail).map(function (m) { return m.message_id; }), ["messenger:M1_x"]);
});

test("detailOwnMessages: a Gmail detail is never filtered (ids don't encode a thread)", () => {
  const detail = { thread_id: "gmail:t1", source: "gmail",
    messages: [{ message_id: "gmail:a" }, { message_id: "gmail:b" }] };
  assert.equal(detailOwnMessages(detail).length, 2);
});

test("detailOwnMessages: no thread_id -> returned as-is (nothing to validate against)", () => {
  const detail = { messages: [{ message_id: "messenger:M1_x" }] };
  assert.equal(detailOwnMessages(detail).length, 1);
});

// a2795 flow 1b: Scott toggles an open thread to Original, a background delta repaints the detail, and the
// view must NOT snap back to the account's Summary default. viewTabForPaint models show()'s tab decision:
// a repaint of the already-open thread (sameOpen) keeps the current tab; only a fresh open takes the default.
test("viewTabForPaint: a live repaint of the open thread keeps the reader's chosen tab (no snap-back)", () => {
  // Fresh open of a Summary-default account: no prior thread rendered -> takes the default.
  assert.equal(viewTabForPaint(false, true, "summary", "summary"), "summary");
  // Reader toggles to Original (current tab is now "original"); a delta fires a repaint of the SAME thread.
  assert.equal(viewTabForPaint(true, true, "original", "summary"), "original");
});

test("viewTabForPaint: a genuinely fresh open takes the account's default tab", () => {
  assert.equal(viewTabForPaint(false, true, "original", "summary"), "summary");
});

test("viewTabForPaint: no AI forces Original regardless of chosen tab or default", () => {
  assert.equal(viewTabForPaint(true, false, "summary", "summary"), "original");
  assert.equal(viewTabForPaint(false, false, "summary", "summary"), "original");
});

// a2795 media: the thread view drops a mirror's attachment placeholder when it has the image to show instead.
test("isMediaPlaceholder: matches the image-attachment placeholders a mirror invents", () => {
  for (const s of ["One image attached", "one photo attached", "3 photos attached", "A sticker attached",
    "One GIF attached", "One video attached", "  2 images attached  "]) {
    assert.ok(isMediaPlaceholder(s), s);
  }
});

test("isMediaPlaceholder: a real caption, or a non-image attachment, is NOT a placeholder (kept)", () => {
  for (const s of ["look at this photo!", "One rich content attachment attached", "One file attached",
    "One voice message attached", "the image is attached to the email", "", "attached"]) {
    assert.ok(!isMediaPlaceholder(s), s);
  }
});

test("thread card (text): Reply and React work on a real text and are greyed with the reason on a preview (a2819)", () => {
  const preview = { source: "messages", from_name: "Pat", message_id: "messages:Lc1_x" };
  const greyed = renderMessageCard(preview, true, false);
  for (const name of ["Reply — " + controlReason("messages", "reply", preview.message_id), "React — " + controlReason("messages", "react", preview.message_id)]) {
    const button = buttonNamed(greyed, name);
    assert.ok(button && button.disabled, name);
  }
  const card = renderMessageCard({ ...preview, message_id: "messages:Mc1_x", reactions: [{ emoji: "❤", count: 1 }, { emoji: "🎉", count: 1 }] }, true, false);
  assert.ok(buttonNamed(card, "Reply") && !buttonNamed(card, "Reply").disabled);
  assert.ok(buttonNamed(card, "React 😂"), "Google Messages' own six");
  assert.equal(buttonNamed(card, "React 😆"), undefined, "not Messenger's");
  // Both reactions fold into one who-reacted cluster now; "React ❤" is only the picker's add button (a2895).
  assert.ok(buttonNamed(card, "Show who reacted"), "the reactions render as a single cluster");
  assert.equal(allButtons(card).filter((b) => b.getAttribute("aria-label") === "React ❤").length, 1, "only the picker offers React ❤");
  assert.equal(buttonNamed(card, "React 🎉"), undefined, "an emoji outside the six is in the cluster, not a picker item");
  const sms = renderMessageCard({ ...preview, message_id: "messages:Mc1_y", sms: true }, true, false);
  const noQuote = buttonNamed(sms, "Reply — A plain SMS text can't be quoted; use the box below");
  assert.ok(noQuote && noQuote.disabled);
  assert.ok(buttonNamed(sms, "React 😂"), "Google Messages offers reactions on SMS");
  assert.equal(controlReason("slack", "reply"), "");
  assert.equal(controlReason("slack", "react"), "");
  for (const control of ["reply", "react"]) assert.match(controlReason("messages", control, "messages:Mc1_~get_x"), /isn't downloaded yet/);
  // A text kept from the chat list after his reply is no bubble either (a2946).
  for (const control of ["reply", "react"]) assert.match(controlReason("messages", control, "messages:Mc1_~line_x"), /only a preview/);
});

const { accountSourceView, accountUrlPayload, accountUrlError } = require("../../web/static/app-settings-detail.js");

test("accountSourceView: a single-URL driver with its page set is not learning, surfaces example/pattern (a2849)", () => {
  const view = accountSourceView({
    driver: "messages", url: "https://messages.google.com/web/conversations/42",
    url_example: "https://messages.google.com/web/conversations/<id>",
    url_pattern: "^https://messages\\.google\\.com/web/",
  });
  assert.equal(view.url, "https://messages.google.com/web/conversations/42");
  assert.equal(view.learning, false);
  assert.equal(view.example, "https://messages.google.com/web/conversations/<id>");
  assert.equal(view.pattern, "^https://messages\\.google\\.com/web/");
});

test("accountSourceView: a gmail account with no page yet is learning, example/pattern surfaced (a2849)", () => {
  const view = accountSourceView({
    driver: "gmail", url: "",
    url_example: "https://mail.google.com/mail/u/0/",
    url_pattern: "^https://mail\\.google\\.com/mail/",
  });
  assert.equal(view.learning, true);
  assert.equal(view.example, "https://mail.google.com/mail/u/0/");
  assert.equal(view.pattern, "^https://mail\\.google\\.com/mail/");
});

test("accountSourceView: a slack account with no page yet is learning (a2849)", () => {
  assert.equal(accountSourceView({ driver: "slack", url: "" }).learning, true);
});

test("accountSourceView: even a gmail account is not learning once it has a page (a2849)", () => {
  assert.equal(accountSourceView({ driver: "gmail", url: "https://mail.google.com/mail/u/0/" }).learning, false);
});

test("accountUrlPayload: an unchanged value (after trimming) is a no-op, so the save is skipped (a2849)", () => {
  assert.equal(accountUrlPayload({ url: "https://mail.google.com/mail/u/0/" }, "https://mail.google.com/mail/u/0/"), null);
  assert.equal(accountUrlPayload({ url: "https://mail.google.com/mail/u/0/" }, "  https://mail.google.com/mail/u/0/  "), null);
  assert.equal(accountUrlPayload({ url: "" }, "   "), null);
});

test("accountUrlPayload: a changed value is trimmed and returned as the PATCH body (a2849)", () => {
  assert.deepEqual(accountUrlPayload({ url: "" }, "  https://mail.google.com/mail/u/1/ "), { url: "https://mail.google.com/mail/u/1/" });
  // Clearing a known URL back to unlearned is a real change, not a no-op.
  assert.deepEqual(accountUrlPayload({ url: "https://mail.google.com/mail/u/0/" }, ""), { url: "" });
});

test("accountUrlError: the rejection message names the expected shape from the account's example (a2849)", () => {
  assert.match(accountUrlError({ url_example: "https://mail.google.com/mail/u/0/" }), /mail\.google\.com\/mail\/u\/0/);
  // Falls back to a plain phrase when there is no example.
  assert.match(accountUrlError({}), /its page/);
});

const { pickerLabelsForAccount } = require("../../web/static/app-picker.js");

test("label picker: a Gmail target gets its own labels and Bento-only ones, never another Gmail account's (a2821)", () => {
  const saved = { nav: global.nav, labels: global.labels };
  global.labels = [{ id: 1, path: "Mine" }, { id: 2, path: "Theirs" }, { id: 3, path: "Bento" }];
  global.nav = { accounts: [
    { address: "a@example.com", kind: "gmail", labels: [{ id: 1, path: "Mine", mirror_pending: true }] },
    { address: "b@example.com", kind: "gmail", labels: [{ id: 2, path: "Theirs" }, { id: 3, path: "Bento", local_only: true }] },
    { address: "slack", kind: "slack", labels: [] },
  ] };
  const offered = (account) => pickerLabelsForAccount(account).map((l) => l.path);
  assert.deepEqual(offered("a@example.com"), ["Mine", "Bento"]);
  assert.equal(pickerLabelsForAccount("a@example.com")[0].mirror_pending, true, "the account's own flags are kept");
  assert.equal(pickerLabelsForAccount("a@example.com")[1].local_only, true);
  assert.deepEqual(offered("b@example.com"), ["Theirs", "Bento"]);
  assert.deepEqual(offered(""), ["Bento"], "mixed or unknown accounts get only what works anywhere");
  Object.assign(global, saved);
});

test("label picker: a chat target (Messenger/Messages/Slack/LinkedIn) is offered EVERY label, each Bento-local (a2872)", () => {
  const saved = { nav: global.nav, labels: global.labels };
  global.labels = [{ id: 1, path: "Mine" }, { id: 2, path: "Friends & Family" }, { id: 3, path: "Bento" }];
  global.nav = { accounts: [
    { address: "a@example.com", kind: "gmail", labels: [{ id: 1, path: "Mine", mirror_pending: true }] },
    { address: "personal@example.com", kind: "gmail", labels: [{ id: 2, path: "Friends & Family" }, { id: 3, path: "Bento", local_only: true }] },
    { address: "messenger", kind: "messenger", labels: [] },
  ] };
  const offered = (account) => pickerLabelsForAccount(account).map((l) => l.path);
  // A Messenger thread can be filed under a personal Gmail label like Friends & Family: every label is offered.
  assert.deepEqual(offered("messenger"), ["Mine", "Friends & Family", "Bento"]);
  // A Gmail label offered to a chat target is applied Bento-locally there, like the chat's own labels.
  const chat = pickerLabelsForAccount("messenger");
  assert.equal(chat[0].local_only, true, "a Gmail label offered to a chat is Bento-local there");
  assert.equal(chat[1].local_only, true);
  assert.equal(chat[2].local_only, true);
  // The Gmail targets are unchanged: each still hides the other Gmail account's labels.
  assert.deepEqual(offered("a@example.com"), ["Mine", "Bento"]);
  assert.deepEqual(offered("personal@example.com"), ["Friends & Family", "Bento"]);
  Object.assign(global, saved);
});

test("thread toolbar (texts): Open in Google Messages asks the extension, never a new window (a2819)", () => {
  const asked = [];
  global.showInGoogleMessages = (tid) => asked.push(tid);
  global.currentThread = { thread_id: "messages:c1", source: "messages", account: "messages", messages: [{ source: "messages" }] };
  const button = buttonNamed(messageToolbar(), "Open in Google Messages");
  assert.ok(button && !button.disabled);
  button.click();
  assert.deepEqual(asked, ["messages:c1"]);
});

test("sendTrouble: a send that may have gone reads Check first, never Not sent/Couldn't send (a2828)", () => {
  // The wording now turns on the server's maybe_sent field, not on the reason's phrasing.
  assert.equal(sendTrouble(true, "no report from the extension"), "Check first: no report from the extension");
  assert.equal(sendTrouble(false, "the tab was closed"), "Not sent: the tab was closed");
  assert.equal(sendTrouble(true, ""), "Check first: it may already have been sent");
  assert.equal(sendTrouble(false, ""), "Not sent");
  assert.equal(sendTrouble(false, "the tab was closed; not sent"), "Not sent: the tab was closed"); // trailing marker trimmed
});

test("failedSends: a restored bubble carries maybe_sent so its Retry warns and confirms (a2828)", () => {
  const base = { source: "messenger", kind: "reply", thread_id: "messenger:42", state: "draft",
    result: "no reply box", body: "hi" };
  const back = failedSends([
    Object.assign({ id: 1, maybe_sent: true, updated_at: "2026-12-30T10:00:00+00:00" }, base),
    Object.assign({ id: 2, maybe_sent: false, updated_at: "2026-12-30T10:01:00+00:00" }, base),
  ], "messenger:42", new Set());
  assert.deepEqual(back.map((p) => [p.draftId, p.maybeSent]), [[1, true], [2, false]]);
});

test("a text bubble that may have gone warns and labels Retry 'Try again (may arrive twice)' (a2828)", () => {
  const failed = (over) => textSendBubble("messages:c1", Object.assign({ state: "failed", body: "hi",
    why: "no report from the extension" }, over));
  const statusOf = (b) => walkNodes(b).find((n) => (n.className || "").indexOf("bento-textsend__status") >= 0);
  const maybe = failed({ maybe_sent: true });
  assert.equal(statusOf(maybe).textContent, "Check first: no report from the extension");
  assert.equal(allButtons(maybe)[0].textContent, "Try again (may arrive twice)"); // the label IS the confirmation
  const plain = failed({ maybe_sent: false });
  assert.equal(statusOf(plain).textContent, "Not sent: no report from the extension");
  assert.equal(allButtons(plain)[0].textContent, "Retry");
});

test("queueText: a maybe_sent text arms with confirm_resend; a plain one does not (a2828)", async () => {
  const calls = [];
  const wasPost = global.postJSON, wasThread = global.currentThread;
  // The arm is the first POST for a draft that already has an id; throw there, so we capture its body and
  // never fall through to the follow-up poll.
  global.postJSON = async (url, body) => { calls.push([url, body]); throw new Error("stop after arm"); };
  global.currentThread = null;
  await queueText("messages:c1", { id: 7, body: "hi", maybe_sent: true });
  await queueText("messages:c1", { id: 8, body: "yo", maybe_sent: false });
  global.postJSON = wasPost; global.currentThread = wasThread;
  const arms = calls.filter(([u]) => /\/arm$/.test(u));
  assert.deepEqual(arms, [["/api/drafts/7/arm", { confirm_resend: true }], ["/api/drafts/8/arm", {}]]);
});

test("a text waiting in Bento gives way only to a new line of its own in the conversation (a2819)", () => {
  const line = (id, body, from = "self") => ({ message_id: id, body_text: body, from_address: from });
  const before = [line("1", "ok")];
  const first = { body: "ok", before };
  const second = { body: "ok", before };
  const there = [line("1", "ok"), line("2", "ok", "+1")];
  assert.deepEqual(textSendsToShow([first], there), [first], "an old ok, or theirs, is not this one");
  assert.deepEqual(textSendsToShow([first, second], [...there, line("3", "ok\n")]), [second], "one line stands for one text");
  const reloaded = { body: "ok", state: "failed" };
  assert.deepEqual(textSendsToShow([reloaded], [...there, line("3", "ok")]), [reloaded], "a failed one stays until he deals with it");
});

// --- Source-health control policy + mirror toggle helpers (a2849 S9a) ---
const { sourceControlReason, openStateLabel, mirrorToggleSetting, mirrorTristate, mirrorSelection } = require("../../web/static/app.js");

// Descriptors as GET /api/sources serves them (recovery fields drive the policy, never a source name).
const DESC_MESSAGES = { id: "messages", label: "Messages", recovery: { wake_tries: 0, reattach_only: true, open_tab: false, open_cap: 0 }, mirror_setting: "messages_mirror", mirror_actions: ["archive", "read"] };
const DESC_GMAIL = { id: "gmail", label: "Gmail", recovery: { wake_tries: 1, reattach_only: false, open_tab: true, open_cap: 5 }, mirror_setting: "gmail_label_mirror", mirror_actions: [] };
const DESC_MESSENGER = { id: "messenger", label: "Messenger", recovery: { wake_tries: 3, reattach_only: false, open_tab: true, open_cap: 5 }, mirror_setting: "messenger_mirror", mirror_actions: ["archive", "read"] };
const DESC_SLACK = { id: "slack", label: "Slack", recovery: { wake_tries: 3, reattach_only: false, open_tab: true, open_cap: 5 }, mirror_setting: null, mirror_actions: [] };

test("sourceControlReason: Messages forbids wake/open_tab/close_duplicates; read_now/reattach always allowed", () => {
  // read_now and reattach are never forbidden, on any source.
  for (const d of [DESC_MESSAGES, DESC_GMAIL, DESC_MESSENGER]) {
    assert.equal(sourceControlReason("read_now", d, "https://x/"), "");
    assert.equal(sourceControlReason("reattach", d, "https://x/"), "");
  }
  // Google Messages is reattach-only, never reloaded, never opened — all three greyed with a reason.
  assert.match(sourceControlReason("wake", DESC_MESSAGES, "https://messages.google.com/web/"), /never reloaded/);
  assert.match(sourceControlReason("close_duplicates", DESC_MESSAGES, "https://messages.google.com/web/"), /second tab/);
  assert.match(sourceControlReason("open_tab", DESC_MESSAGES, "https://messages.google.com/web/"), /never opened/);
  // A normal source (Gmail) allows wake / close_duplicates / open_tab once it has a URL.
  assert.equal(sourceControlReason("wake", DESC_GMAIL, "https://mail.google.com/mail/u/0/"), "");
  assert.equal(sourceControlReason("close_duplicates", DESC_GMAIL, "https://mail.google.com/mail/u/0/"), "");
  assert.equal(sourceControlReason("open_tab", DESC_GMAIL, "https://mail.google.com/mail/u/0/"), "");
  // open_tab is refused until the account has learned its URL, whatever the source.
  assert.match(sourceControlReason("open_tab", DESC_GMAIL, ""), /learning its URL/);
});

test("openStateLabel: plain words with 'attempt N of M' from the descriptor's open_cap", () => {
  assert.equal(openStateLabel("idle", 0, 5), "");
  assert.equal(openStateLabel("", 0, 5), "");
  assert.equal(openStateLabel("gave_up", 5, 5), "gave up, click to open (attempt 5 of 5)");
  assert.equal(openStateLabel("waiting", 2, 5), "waiting to open (attempt 2 of 5)");
  assert.equal(openStateLabel("waiting", 2, 0), "waiting to open"); // no cap to count against
});

test("mirrorToggleSetting: renders for Messages/Messenger, not Gmail (no actions) or Slack (no setting)", () => {
  assert.equal(mirrorToggleSetting(DESC_MESSAGES), "messages_mirror");
  assert.equal(mirrorToggleSetting(DESC_MESSENGER), "messenger_mirror");
  assert.equal(mirrorToggleSetting(DESC_GMAIL), ""); // has a setting but no mirror_actions
  assert.equal(mirrorToggleSetting(DESC_SLACK), ""); // no mirror_setting at all
});

test("mirrorTristate/mirrorSelection: Off/Dry run/On round-trip", () => {
  assert.deepEqual(mirrorTristate("off"), { enabled: false, dry_run: true });
  assert.deepEqual(mirrorTristate("dry"), { enabled: true, dry_run: true });
  assert.deepEqual(mirrorTristate("on"), { enabled: true, dry_run: false });
  assert.equal(mirrorSelection({ enabled: false, dry_run: true }), "off");
  assert.equal(mirrorSelection({ enabled: true, dry_run: true }), "dry");
  assert.equal(mirrorSelection({ enabled: true, dry_run: false }), "on");
  assert.equal(mirrorSelection(null), "off");
});

// --- renderSearchStatusStrip (app-inbox.js) -------------------------------------------------------------
// The strip's DOM builder has no module export and shares one lexical scope with app-state.js (its
// `searchStripRows` / `searchStripMeta`) and app-helpers.js (its `el`), so we concatenate those three parts
// into ONE program under a tiny fake document -- exactly how the browser loads them as classic scripts --
// and append a thin driver that sets the strip model and returns the rendered node for inspection (a2923).
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadStrip() {
  const STATIC = path.join(__dirname, "..", "..", "web", "static");
  // app.js first (its module-scope helpers and `BENTO_SOURCES` back the strip's no-web-search notice, a2943),
  // then the state/helpers/inbox parts -- exactly the browser's classic-script load order.
  const src = ["app.js", "app-state.js", "app-helpers.js", "app-inbox.js"]
    .map(function (f) { return fs.readFileSync(path.join(STATIC, f), "utf8"); })
    .join("\n")
    + "\nglobalThis.__renderStrip = function (rows, meta, accounts, sources) {"
    + " searchStripRows = rows; searchStripMeta = meta;"
    + " if (accounts) enabledAccounts = accounts; if (sources) BENTO_SOURCES = sources;"
    + " return renderSearchStatusStrip(); };";
  const nothing = () => undefined;
  const mk = function (tag) {
    return {
      tagName: tag, className: "", textContent: "", children: [], attrs: {},
      classList: { add: nothing, remove: nothing, toggle: nothing, contains: function () { return false; } },
      appendChild: function (c) { this.children.push(c); return c; },
      setAttribute: function (k, v) { this.attrs[k] = v; },
      addEventListener: nothing,
      querySelector: function () { return mk("div"); }, // the module-scope DOM handles chain .querySelector at load
      querySelectorAll: function () { return []; },
    };
  };
  const matchMedia = function () { return { matches: false, addEventListener: nothing, addListener: nothing }; };
  const ctx = {
    console: console,
    localStorage: { getItem: function () { return null; }, setItem: nothing },
    matchMedia: matchMedia,
    document: {
      createElement: mk,
      documentElement: { classList: { toggle: nothing } },
      querySelector: function () { return null; }, // applyTheme's meta lookup: null is fine
      getElementById: function () { return mk("div"); },
      body: { appendChild: nothing },
    },
  };
  ctx.window = ctx; // the app reads window.matchMedia / window.* off the global
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx, { filename: "app-strip-bundle.js" });
  return ctx.__renderStrip;
}

// Every non-empty textContent in the tree, in order -- the row labels and the end line.
function stripTexts(node) {
  const out = [];
  (function walk(n) {
    if (!n) return;
    if (n.textContent) out.push(n.textContent);
    (n.children || []).forEach(walk);
  })(node);
  return out;
}

test("renderSearchStatusStrip: an unasked row reads the exact 'couldn't ask … busy' words (a2923)", () => {
  const render = loadStrip();
  const strip = render([{ kind: "gmail", label: "Gmail", state: "unasked", found: 0 }], { done: true, atDeadline: false });
  assert.deepEqual(stripTexts(strip), ["Couldn't ask Gmail: it was busy. Search again in a minute."]);
});

test("renderSearchStatusStrip: an unasked row that found some through another account appends the count (a2923)", () => {
  const render = loadStrip();
  const strip = render([{ kind: "slack", label: "Slack", state: "unasked", found: 3 }], { done: true, atDeadline: false });
  assert.deepEqual(stripTexts(strip), ["Couldn't ask Slack: it was busy. Search again in a minute. · 3 found"]);
});

test("renderSearchStatusStrip: an unsearched row says why and what to do, and no older-matches claim follows (a2927)", () => {
  const render = loadStrip();
  const said = (reason, found) => stripTexts(render(
    [{ kind: "gmail", label: "Gmail", state: "unasked", found: found || 0, reason: reason }], { done: true, atDeadline: false }));
  assert.deepEqual(said("busy"), ["Couldn't ask Gmail: it was busy. Search again in a minute."]);
  assert.deepEqual(said("no_tab"), ["Couldn't search Gmail: it isn't open in a browser tab. Open it and search again."]);
  assert.deepEqual(said("no_answer"), ["Couldn't search Gmail: its tab didn't answer. Click that tab once and search again."]);
  assert.deepEqual(said("failed", 2), ["Couldn't search Gmail: the search didn't work on its page. Search again in a minute. · 2 found"]);
});

test("renderSearchStatusStrip: no reason Google Messages wasn't searched tells Scott to reload its tab (a2943)", () => {
  const render = loadStrip();
  for (const reason of ["busy", "no_tab", "asleep", "no_answer", "failed", undefined]) {
    const [said] = stripTexts(render(
      [{ kind: "messages", label: "Google Messages", state: "unasked", found: 0, reason: reason }], { done: true, atDeadline: false }));
    assert.match(said, /Google Messages: /);
    assert.doesNotMatch(said, /reload|refresh/i);
  }
});

test("renderSearchStatusStrip: a sleeping tab is to be clicked, never opened again (a2943)", () => {
  const [said] = stripTexts(loadStrip()(
    [{ kind: "messages", label: "Google Messages", state: "unasked", found: 0, reason: "asleep" }], { done: true, atDeadline: false }));
  assert.equal(said, "Couldn't search Google Messages: its tab is asleep in Chrome. Click that tab once and search again.");
  assert.doesNotMatch(said, /open/i);
});

test("renderSearchStatusStrip: Google Messages shows the no-web-search notice, never 'Couldn't search' (a2943)", () => {
  // Its web app has no message search (Dolza 2 probe), so Bento never drives the page: the strip says so
  // plainly and leans on stored search, with no platform-search row and no failure wording.
  const accounts = [{ address: "messages", kind: "messages", enabled: true }];
  const sources = { messages: { id: "messages", label: "Google Messages", search: false } };
  const strip = loadStrip()([], { done: false, atDeadline: false }, accounts, sources);
  const texts = stripTexts(strip);
  assert.deepEqual(texts, ["Google Messages can't be searched on the web; showing stored messages"]);
  texts.forEach((t) => assert.doesNotMatch(t, /Couldn't search/i));
});


test("renderSearchStatusStrip: matches Bento couldn't check are counted and linked, never 'No older matches.' (a2968)", () => {
  const render = loadStrip();
  const at = (cid) => "https://www.linkedin.com/messaging/thread/" + cid + "/";
  const ann = { name: "Ann Lee", url: at("2-ann=="), unread: true };
  const bob = { name: "Bob Ng", url: at("2-bob=="), unread: false };
  const strip = (unchecked, found) => render([{ kind: "linkedin", label: "LinkedIn", state: "done", found: found, unchecked: unchecked }], { done: true, atDeadline: false });
  assert.deepEqual(stripTexts(strip([ann], 0)), ["LinkedIn · 1 not checked",
    "LinkedIn lists this conversation as a match, but Bento didn't check it: ", "Ann Lee (unread)"]);
  const two = strip([ann, bob], 3);
  assert.deepEqual(stripTexts(two), ["LinkedIn · 3 found · 2 not checked",
    "LinkedIn lists these conversations as matches, but Bento didn't check them: ", "Ann Lee (unread)", ", ", "Bob Ng"]);
  const links = two.children.at(-1).children.filter((n) => n.tagName === "a");
  assert.deepEqual(links.map((a) => [a.href, a.rel]), [[ann.url, "noopener noreferrer"], [bob.url, "noopener noreferrer"]]);
});

test("renderSearchStatusStrip: 'No older matches.' only when every source actually ran (a2923)", () => {
  const render = loadStrip();
  // A source unasked -> Bento doesn't know there are no older matches, so the end line is withheld.
  const withUnasked = render(
    [{ kind: "gmail", label: "Gmail", state: "done", found: 0 }, { kind: "slack", label: "Slack", state: "unasked", found: 0 }],
    { done: true, atDeadline: false }
  );
  assert.ok(!stripTexts(withUnasked).includes("No older matches."));
  // Every source ran and reported done with nothing -> the clear end line shows.
  const allDone = render(
    [{ kind: "gmail", label: "Gmail", state: "done", found: 0 }, { kind: "slack", label: "Slack", state: "done", found: 0 }],
    { done: true, atDeadline: false }
  );
  assert.ok(stripTexts(allDone).includes("No older matches."));
});

// --- loadMoreResults paging + renderEmptyState + undo (app-inbox.js / app-actions.js) -------------------
// These share the classic-script scope with app-state.js (the search* state, inboxRoot, nav, selection) and
// app-helpers.js (`el`), so we load those parts as ONE program under the fake document. app-actions.js comes in
// too (for the real withUnsettledActions, applyActionLocally, captureActionSnapshot and putListsBack the undo
// tests exercise); only showToast (from app-shell.js) is stubbed, applyCurrentView's real render cascade is
// neutralised in init, and the functions are driven directly.
function loadInbox(getJSON) {
  const STATIC = path.join(__dirname, "..", "..", "web", "static");
  const src = ["app.js", "app-state.js", "app-helpers.js", "app-inbox.js", "app-actions.js"]
    .map(function (f) { return fs.readFileSync(path.join(STATIC, f), "utf8"); })
    .join("\n")
    + "\nfunction showToast() {}"
    + "\nglobalThis.__inbox = {"
    + "  init: function () { applyCurrentView = function () {}; getJSON = __getJSON; },"
    + "  setSearch: function (results, wanted, query, unloaded) {"
    + "    searchMode = true; searchQuery = query; showSearchResults(results); searchWanted = wanted;"
    + "    searchUnloaded = unloaded || 0; searchLoadingMore = false; loadSeq = 1; searchReadSeq = 0; searchShownSeq = 0; },"
    + "  loadMore: function () { return loadMoreResults(); },"
    + "  snapshot: function () { return captureActionSnapshot(); },"
    + "  apply: function (verb, ids) { applyActionLocally(verb, ids); },"
    + "  putBack: function (snap) { return putListsBack(snap); },"
    + "  state: function () { return { results: searchResults, wanted: searchWanted, unloaded: searchUnloaded, loadingMore: searchLoadingMore, shownIds: Array.from(searchShownIds) }; },"
    + "  emptyState: function (accounts, sel) { inboxRoot.children.length = 0;" // the fake node's textContent='' keeps children
    + "    nav = { accounts: accounts }; selection = sel; renderEmptyState(); return inboxRoot; },"
    + "};";
  const nothing = function () { return undefined; };
  const mk = function (tag) {
    return {
      tagName: tag, className: "", textContent: "", children: [], attrs: {},
      classList: { add: nothing, remove: nothing, toggle: nothing, contains: function () { return false; } },
      appendChild: function (c) { this.children.push(c); return c; },
      setAttribute: function (k, v) { this.attrs[k] = v; },
      addEventListener: nothing,
      querySelector: function () { return mk("div"); },
      querySelectorAll: function () { return []; },
    };
  };
  const matchMedia = function () { return { matches: false, addEventListener: nothing, addListener: nothing }; };
  const ctx = {
    console: console, __getJSON: getJSON, encodeURIComponent: encodeURIComponent, Date: Date,
    localStorage: { getItem: function () { return null; }, setItem: nothing },
    matchMedia: matchMedia,
    document: {
      createElement: mk, documentElement: { classList: { toggle: nothing } },
      querySelector: function () { return null; }, getElementById: function () { return mk("div"); },
      body: { appendChild: nothing }, addEventListener: nothing, // app-actions.js binds a keydown handler at load
    },
  };
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx, { filename: "app-inbox-bundle.js" });
  ctx.__inbox.init();
  return ctx.__inbox;
}

// A /api/threads server that records the offset/limit of each read and serves `total` rows by thread id.
function pagingServer(total) {
  const seen = [];
  return {
    seen: seen,
    getJSON: async function (url) {
      const off = Number((url.match(/offset=(\d+)/) || [])[1] || 0);
      const lim = Number((url.match(/limit=(\d+)/) || [])[1] || 0);
      seen.push(off);
      const rows = [];
      for (let i = off; i < Math.min(off + lim, total); i += 1) rows.push({ thread_id: "t:" + i });
      return { threads: rows, total: total };
    },
  };
}

test("loadMoreResults pages from the last offset, never re-reading the prefix (finding 2, #190)", async () => {
  const srv = pagingServer(200);
  const inbox = loadInbox(srv.getJSON);
  const first = [];
  for (let i = 0; i < 25; i += 1) first.push({ thread_id: "t:" + i });
  inbox.setSearch(first, 25, "lunch"); // a first page already on screen

  await inbox.loadMore();
  assert.deepEqual(srv.seen, [25], "asked for the page AFTER the 25 on screen, not a re-read from 0");
  const st = inbox.state();
  assert.equal(st.results.length, 50, "the 25 kept plus 25 appended");
  assert.equal(st.results[0].thread_id, "t:0", "the prefix is untouched");
  assert.equal(st.results[25].thread_id, "t:25", "the new page follows it");
  assert.equal(st.unloaded, 150, "200 total minus 50 shown");

  srv.seen.length = 0;
  await inbox.loadMore();
  assert.deepEqual(srv.seen, [50], "the next Load more pages from 50, still one page");
  assert.equal(inbox.state().results.length, 75);
});

test("renderEmptyState nudges the extension only when no account is connected (finding 4, #190)", () => {
  const inbox = loadInbox(async function () { return { threads: [], total: 0 }; });

  const noAccounts = stripTexts(inbox.emptyState([], { kind: "allinboxes" }));
  assert.ok(noAccounts.includes("Your inbox is empty"), "titles the nudge");
  assert.ok(noAccounts.some(function (t) { return /Chrome extension/.test(t); }), "tells him to install the extension");

  const withAccounts = stripTexts(inbox.emptyState([{ address: "me", kind: "gmail" }], { kind: "allinboxes" }));
  assert.ok(withAccounts.includes("Inbox zero. Nothing left to file."), "an emptied inbox with accounts is inbox zero");
  assert.ok(!withAccounts.some(function (t) { return /Chrome extension/.test(t); }), "and never the extension nudge");

  const folder = stripTexts(inbox.emptyState([], { kind: "folder", folder: "starred" }));
  assert.ok(folder.some(function (t) { return /is empty/.test(t); }), "a non-inbox folder just reads empty");
  assert.ok(!folder.some(function (t) { return /Chrome extension/.test(t); }), "never the nudge, even with no accounts");
});

test("loadMoreResults after a re-sort dedups the shifted page and never sticks (finding 2 regression, #190)", async () => {
  // A platform hit ("ancient") landed on top between the shown page and this read, shifting every row down one
  // (a2988). Paging from the last offset now returns a row already on screen; Load more must append only the
  // genuinely new rows (no duplicate, no skip) and must always clear its loading flag so it can run again.
  const server = async function (url) {
    const off = Number((url.match(/offset=(\d+)/) || [])[1] || 0);
    const lim = Number((url.match(/limit=(\d+)/) || [])[1] || 0);
    const all = ["ancient"]; // the re-sorted server ordering: ancient, then t:0..t:39
    for (let i = 0; i < 40; i += 1) all.push("t:" + i);
    return { threads: all.slice(off, off + lim).map(function (id) { return { thread_id: id }; }), total: all.length };
  };
  const inbox = loadInbox(server);
  // On screen before the merge: t:0..t:24. The re-sort (ancient on top) means offset 25 now points at t:24 again.
  const shown = [];
  for (let i = 0; i < 25; i += 1) shown.push({ thread_id: "t:" + i });
  inbox.setSearch(shown, 25, "q");

  await inbox.loadMore();
  const ids = inbox.state().results.map(function (t) { return t.thread_id; });
  assert.equal(new Set(ids).size, ids.length, "no duplicate rows after the shifted-window page");
  assert.equal(ids.filter(function (x) { return x === "t:24"; }).length, 1, "the row the shift re-served (t:24) appears once");
  assert.ok(ids.includes("t:39"), "the genuinely new rows are appended");
  assert.equal(inbox.state().loadingMore, false, "the loading flag is cleared");

  // A second Load more still runs — the flag was not left stuck (the CI flow-36 failure).
  const beforeLen = inbox.state().results.length;
  await inbox.loadMore();
  assert.ok(inbox.state().results.length >= beforeLen, "a second Load more is not blocked");
});

test("searchShownIds is rebuilt on replace and extended on append, not rescanned (finding 2 perf, #190)", async () => {
  const server = async function (url) {
    const off = Number((url.match(/offset=(\d+)/) || [])[1] || 0);
    const lim = Number((url.match(/limit=(\d+)/) || [])[1] || 0);
    const all = [];
    for (let i = 0; i < 40; i += 1) all.push("t:" + i);
    return { threads: all.slice(off, off + lim).map(function (id) { return { thread_id: id }; }), total: all.length };
  };
  const inbox = loadInbox(server);

  // Replaced results: the set is rebuilt to exactly those ids.
  inbox.setSearch([{ thread_id: "t:0" }, { thread_id: "t:1" }], 2, "q");
  assert.deepEqual([...inbox.state().shownIds].sort(), ["t:0", "t:1"], "rebuilt to match the replaced list");

  // Appended page: the set gains the new ids and still has one entry per shown row.
  await inbox.loadMore();
  const st = inbox.state();
  assert.equal(st.shownIds.length, st.results.length, "one id per shown result after append");
  assert.equal(new Set(st.shownIds).size, st.shownIds.length, "no duplicate ids in the set");
  assert.ok(st.shownIds.includes("t:2"), "the appended page's ids are added");
});

test("loadMoreResults appends in place, never copying the whole list (finding r5120736724, #190)", async () => {
  const srv = pagingServer(100);
  const inbox = loadInbox(srv.getJSON);
  const first = [];
  for (let i = 0; i < 25; i += 1) first.push({ thread_id: "t:" + i });
  inbox.setSearch(first, 25, "q", 75);

  const before = inbox.state().results; // the live array backing the view
  await inbox.loadMore();
  const after = inbox.state();
  assert.strictEqual(after.results, before, "the same array is grown in place, not replaced by a concat copy");
  assert.equal(after.results.length, 50, "the page is appended");
  assert.ok(after.results.some(function (t) { return t.thread_id === "t:49"; }), "the new rows are there");
  assert.equal(after.shownIds.length, 50, "the id set grew in the same pass, one entry per row");
});

// A /api/threads server over a mutable ordered id list, so a trash can take a row (and the total) away.
function mutableServer(ids) {
  return {
    remove: function (id) { const i = ids.indexOf(id); if (i >= 0) ids.splice(i, 1); },
    getJSON: async function (url) {
      const off = Number((url.match(/offset=(\d+)/) || [])[1] || 0);
      const lim = Number((url.match(/limit=(\d+)/) || [])[1] || 0);
      return { threads: ids.slice(off, off + lim).map(function (id) { return { thread_id: id }; }), total: ids.length };
    },
  };
}

test("undo after trash + Load more restores the trashed row AND keeps the paged-in page (bug in 445dc7d, #190)", async () => {
  // The persistent shown-id set made undo lose data: putListsBack replaced searchResults from the snapshot (which
  // predates the extra page) without touching searchShownIds, so the page vanished and its ids stayed in the set,
  // filtering it out of every later Load more.
  const ids = [];
  for (let i = 0; i < 100; i += 1) ids.push("t:" + i);
  const srv = mutableServer(ids);
  const inbox = loadInbox(srv.getJSON);
  const first = [];
  for (let i = 0; i < 25; i += 1) first.push({ thread_id: "t:" + i });
  inbox.setSearch(first, 25, "q", 75); // 25 of 100 shown

  const snap = inbox.snapshot();
  inbox.apply("trash", ["t:5"]);       // leaves the list at once ...
  srv.remove("t:5");                   // ... and the server has it queued, so the count drops too
  assert.ok(!inbox.state().results.some(function (t) { return t.thread_id === "t:5"; }), "trashed row gone on apply");

  await inbox.loadMore();              // pages t:25..t:49 in below the 24 still shown
  assert.ok(inbox.state().results.some(function (t) { return t.thread_id === "t:49"; }), "a second page is loaded");

  assert.equal(inbox.putBack(snap), true, "the snapshot is still for the list on screen");
  const st = inbox.state();
  const rowIds = st.results.map(function (t) { return t.thread_id; });
  assert.ok(rowIds.includes("t:5"), "undo brings the trashed row back");
  assert.ok(rowIds.includes("t:49"), "and keeps the page loaded after the trash");
  assert.equal(new Set(rowIds).size, rowIds.length, "no duplicate rows");
  assert.deepEqual([...st.shownIds].sort(), rowIds.slice().sort(), "the id set matches the list exactly");
  assert.equal(st.results.length + st.unloaded, 100, "shown + held is the whole result set again");

  // And a later Load more still brings genuinely new rows -- the set is not stuck filtering the recovered page.
  await inbox.loadMore();
  const grown = inbox.state();
  assert.ok(grown.results.length > 50, "Load more runs on after undo and brings new rows");
  assert.equal(new Set(grown.results.map(function (t) { return t.thread_id; })).size, grown.results.length,
    "and still no duplicates");
});

test("undo after star + Load more reverts the star and keeps the paged-in page (bug in 445dc7d, #190)", async () => {
  const ids = [];
  for (let i = 0; i < 100; i += 1) ids.push("t:" + i);
  const inbox = loadInbox(mutableServer(ids).getJSON);
  const first = [];
  for (let i = 0; i < 25; i += 1) first.push({ thread_id: "t:" + i, starred: false });
  inbox.setSearch(first, 25, "q", 75);

  const snap = inbox.snapshot();
  inbox.apply("star", ["t:5"]);        // a copied row (new object, starred:true) in a fresh array
  assert.equal(inbox.state().results.find(function (t) { return t.thread_id === "t:5"; }).starred, true, "starred on apply");

  await inbox.loadMore();
  assert.ok(inbox.state().results.some(function (t) { return t.thread_id === "t:49"; }), "a second page is loaded");

  inbox.putBack(snap);
  const st = inbox.state();
  const rowIds = st.results.map(function (t) { return t.thread_id; });
  assert.equal(st.results.find(function (t) { return t.thread_id === "t:5"; }).starred, false, "undo restores the unstarred row");
  assert.ok(rowIds.includes("t:49"), "and keeps the page loaded after the star");
  assert.equal(new Set(rowIds).size, rowIds.length, "no duplicate rows");
  assert.deepEqual([...st.shownIds].sort(), rowIds.slice().sort(), "the id set matches the list");
});

test("undo after a same-array action + Load more merges the shared array without doubling it (#190)", async () => {
  // "mute" doesn't touch the visible list, so listAfterAction returns the SAME array: searchResults stays the very
  // array the snapshot holds, and the in-place Load more then grows the snapshot's array too. The merge must see
  // they are one array and not append the page on top of itself.
  const ids = [];
  for (let i = 0; i < 100; i += 1) ids.push("t:" + i);
  const inbox = loadInbox(mutableServer(ids).getJSON);
  const first = [];
  for (let i = 0; i < 25; i += 1) first.push({ thread_id: "t:" + i });
  inbox.setSearch(first, 25, "q", 75);

  const snap = inbox.snapshot();
  inbox.apply("mute", ["t:5"]);        // a no-op on the list: searchResults stays the array in the snapshot
  await inbox.loadMore();              // pushes the next page in place -- onto the snapshot's array too

  inbox.putBack(snap);
  const st = inbox.state();
  const rowIds = st.results.map(function (t) { return t.thread_id; });
  assert.equal(new Set(rowIds).size, rowIds.length, "the shared array is not merged into itself twice");
  assert.ok(rowIds.includes("t:49"), "the paged-in rows are kept");
  assert.equal(rowIds.length, 50, "25 snapshot rows plus the one page, each counted once");
  assert.deepEqual([...st.shownIds].sort(), rowIds.slice().sort(), "the id set matches the list");
});
