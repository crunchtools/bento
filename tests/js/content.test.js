"use strict";

// Unit tests for the pure not-ready reply the Gmail content script sends when a mirror batch finds
// the tab not ready. The content script's browser wiring is skipped under node (no window), so only
// this pure helper runs here. The implementation is the source of truth.

const test = require("node:test");
const assert = require("node:assert/strict");

const { notReadyResults } = require("../../extension/chrome/content.js");

test("notReadyResults: every action is reported retry:true, not a bare failure", () => {
  const out = notReadyResults([{ id: 1, action: "archive" }, { id: 2, action: "relabel" }]);
  assert.deepEqual(out, [
    { id: 1, ok: false, retry: true, error: "Gmail session not ready" },
    { id: 2, ok: false, retry: true, error: "Gmail session not ready" },
  ]);
});

test("notReadyResults: keeps each action's id so the server can match the outcome", () => {
  const out = notReadyResults([{ id: 264 }]);
  assert.equal(out[0].id, 264);
  // retry:true is the whole point -- without it the server treats not-ready as a Gmail refusal and
  // burns the action's terminal tries, bouncing the mail back into the inbox.
  assert.equal(out[0].retry, true);
  assert.equal(out[0].ok, false);
});

test("notReadyResults: an empty or missing batch yields an empty reply, never throws", () => {
  assert.deepEqual(notReadyResults([]), []);
  assert.deepEqual(notReadyResults(undefined), []);
});

const { confirmChange, groupActions } = require("../../extension/chrome/content.js");

// --- confirmChange: the fix for "Gmail said 200 but never applied it" -------------------------
// A filing is two Gmail changes (label, then archive). Gmail can answer 200 yet apply nothing -- a
// thread re-keyed by a sync, or an archive that lost the per-thread revision race to the label change
// -- and the extension used to trust the 200 and report the thread filed. It then showed in Bento as
// filed (in_inbox 0) while a complete Gmail inbox pass kept listing it, bouncing it back +1 at a time.
// confirmChange re-reads the labels Gmail echoed in its mutate response and only believes a change
// that landed.

test("confirmChange: an archive Gmail accepted (200) but did not apply is reported not-done", () => {
  // t1 is still in the inbox (^i present) though Gmail answered 200: the bug, now caught.
  const v = confirmChange({ add: [], remove: ["^i"], threads: ["111"] }, { "111": ["^i", "^x_7"] });
  assert.equal(v.ok, false);
  assert.match(v.error, /\^i/); // content-free: a label token, never message text
});

test("confirmChange: an archive Gmail actually applied is confirmed done", () => {
  const v = confirmChange({ add: [], remove: ["^i"], threads: ["111"] }, { "111": ["^x_7"] });
  assert.deepEqual(v, { ok: true, error: "" });
});

test("confirmChange: a relabel whose label never landed is reported not-done", () => {
  const v = confirmChange({ add: ["^x_7"], remove: [], threads: ["111"] }, { "111": ["^i"] });
  assert.equal(v.ok, false);
  assert.match(v.error, /\^x_7/);
});

test("confirmChange: the atomic filing is done only when the label landed AND the inbox was left", () => {
  const spec = { add: ["^x_7"], remove: ["^i"], threads: ["111"] };
  // Labelled and out of the inbox: the whole filing stuck.
  assert.equal(confirmChange(spec, { "111": ["^x_7"] }).ok, true);
  // Labelled but still in the inbox (the exact symptom): not done.
  assert.equal(confirmChange(spec, { "111": ["^x_7", "^i"] }).ok, false);
});

test("confirmChange: no response map trusts the 200, so a working mutate is never failed", () => {
  // confirmLabels returns undefined when Gmail's body is absent or unparseable: degrade safely.
  assert.deepEqual(confirmChange({ add: [], remove: ["^i"], threads: ["111"] }, undefined),
    { ok: true, error: "" });
});

test("confirmChange: a response naming only other threads is no evidence, so it trusts the 200", () => {
  const v = confirmChange({ add: [], remove: ["^i"], threads: ["111"] }, { "999": ["^i"] });
  assert.deepEqual(v, { ok: true, error: "" });
});

test("confirmChange: across several target threads, any one not applied fails the change", () => {
  const spec = { add: [], remove: ["^i"], threads: ["111", "222"] };
  // 111 left the inbox but 222 did not.
  assert.equal(confirmChange(spec, { "111": ["^x_7"], "222": ["^i"] }).ok, false);
  assert.equal(confirmChange(spec, { "111": ["^x_7"], "222": ["^x_8"] }).ok, true);
});

test("confirmChange: malformed input is safe and never throws", () => {
  assert.deepEqual(confirmChange(undefined, undefined), { ok: true, error: "" });
  assert.deepEqual(confirmChange({}, {}), { ok: true, error: "" });
  assert.deepEqual(confirmChange({ remove: ["^i"], threads: ["1"] }, { "1": "not-an-array" }),
    { ok: true, error: "" });
});

// --- groupActions: fold a thread's label + archive into ONE atomic mutate ----------------------

test("groupActions: a relabel and the archive filing the same thread become one atomic group", () => {
  const relabel = { id: 1, action: "relabel", gmail_thread_ids: ["a1"], add_labels: ["Orders"] };
  const archive = { id: 2, action: "archive", gmail_thread_ids: ["a1"] };
  const groups = groupActions([relabel, archive]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0], [relabel, archive]);
});

test("groupActions: three rows filing one thread (relabel, delabel, archive) merge into one group", () => {
  const rows = [
    { id: 1, action: "relabel", gmail_thread_ids: ["a1"], add_labels: ["Orders"] },
    { id: 2, action: "delabel", gmail_thread_ids: ["a1"] },
    { id: 3, action: "archive", gmail_thread_ids: ["a1"] },
  ];
  const groups = groupActions(rows);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].length, 3);
});

test("groupActions: actions on different threads stay in separate groups", () => {
  const a = { id: 1, action: "relabel", gmail_thread_ids: ["a1"], add_labels: ["Orders"] };
  const b = { id: 2, action: "archive", gmail_thread_ids: ["a2"] };
  const groups = groupActions([a, b]);
  assert.deepEqual(groups, [[a], [b]]);
});

test("groupActions: a snooze is never merged, even onto the same thread", () => {
  const snooze = { id: 1, action: "snooze", gmail_thread_ids: ["a1"], wake_ms: 1 };
  const archive = { id: 2, action: "archive", gmail_thread_ids: ["a1"] };
  const groups = groupActions([snooze, archive]);
  assert.deepEqual(groups, [[snooze], [archive]]);
});

test("groupActions: a multi-thread (bulk) action is never merged", () => {
  const bulk = { id: 1, action: "relabel", gmail_thread_ids: ["a1", "a2"], add_labels: ["Orders"] };
  const archive = { id: 2, action: "archive", gmail_thread_ids: ["a1"] };
  const groups = groupActions([bulk, archive]);
  assert.deepEqual(groups, [[bulk], [archive]]);
});

test("groupActions: an unknown verb is its own group of one", () => {
  const a = { id: 1, action: "frobnicate", gmail_thread_ids: ["a1"] };
  const b = { id: 2, action: "archive", gmail_thread_ids: ["a1"] };
  const groups = groupActions([a, b]);
  assert.deepEqual(groups, [[a], [b]]);
});

test("groupActions: opposing same-thread actions (read + unread) still group; applyGroup unwinds the conflict", () => {
  // Grouping is by thread, not by whether the labels oppose. read removes ^u and unread adds ^u, so
  // the merged change would carry ^u in both add and remove; applyGroup detects that and falls back to
  // applying them one at a time in order. This test pins the grouping; the unwind lives in applyGroup.
  const read = { id: 1, action: "read", gmail_thread_ids: ["a1"] };
  const unread = { id: 2, action: "unread", gmail_thread_ids: ["a1"] };
  assert.deepEqual(groupActions([read, unread]), [[read, unread]]);
});

test("groupActions: a lone action is a group of one; empty or missing input is safe", () => {
  const a = { id: 1, action: "archive", gmail_thread_ids: ["a1"] };
  assert.deepEqual(groupActions([a]), [[a]]);
  assert.deepEqual(groupActions([]), []);
  assert.deepEqual(groupActions(undefined), []);
});

const { whoamiReply, gmailUrlKey } = require("../../extension/chrome/content.js");

test("whoamiReply: a tab whose page script saw a session reports session:true and its url_key", () => {
  assert.deepEqual(whoamiReply("a@example.com", { session: true }, "https://mail.google.com/mail/u/1/"),
    { account: "a@example.com", url_key: "https://mail.google.com/mail/u/1/", session: true });
});

test("whoamiReply: a timed-out or failed probe reports session:false, never throws", () => {
  // gm() resolves {status: 0, error: "session timed out"} when the page script never answers.
  assert.deepEqual(whoamiReply("a@example.com", { status: 0, error: "session timed out" }),
    { account: "a@example.com", url_key: "", session: false });
  assert.deepEqual(whoamiReply("a@example.com", undefined), { account: "a@example.com", url_key: "", session: false });
  assert.deepEqual(whoamiReply("a@example.com", { session: "yes" }), { account: "a@example.com", url_key: "", session: false });
});

test("gmailUrlKey: reduces a mailbox tab to its account URL, dropping conversation, label and #view", () => {
  assert.equal(gmailUrlKey("https://mail.google.com/mail/u/0/#inbox"), "https://mail.google.com/mail/u/0/");
  assert.equal(gmailUrlKey("https://mail.google.com/mail/u/1/#label/Events/FMfcg123"),
    "https://mail.google.com/mail/u/1/");
  // A popped-out message window names its own account URL, as the keep-awake pass has always grouped it.
  assert.equal(gmailUrlKey("https://mail.google.com/mail/u/0/d/abc123/#all"),
    "https://mail.google.com/mail/u/0/d/abc123/");
  // Not a mailbox URL: "" so nothing is learned.
  assert.equal(gmailUrlKey("https://mail.google.com/chat/u/0/"), "");
  assert.equal(gmailUrlKey(""), "");
});

const { inboxCategories } = require("../../extension/chrome/content.js");

test("inboxCategories: groups each message's hex under its category, across both label families", () => {
  const out = inboxCategories([
    { hex: "a1", labels: ["^i", "^smartlabel_promo"] },
    { hex: "a2", labels: ["^sq_ig_i_social"] },         // the older family maps too
    { hex: "a3", labels: ["^i", "^u"] },               // Primary -> no non-primary category
    { hex: "a4", labels: ["^smartlabel_promo"] },       // a second promotion
    { hex: "a5", labels: [] },                           // no labels -> uncategorised
    { hex: "a6", labels: ["^smartlabel_notification"] }, // Updates
    { hex: "a7", labels: ["^smartlabel_group"] },        // Forums
    { hex: "a8", labels: ["^i", "^u", "^smartlabel_personal"] }, // Primary marker -> primary
    { hex: "a9", labels: ["^x_42"] },                    // a user label is not a category
  ]);
  assert.deepEqual(out.categories, {
    primary: ["a8"],
    social: ["a2"],
    promotions: ["a1", "a4"],
    updates: ["a6"],
    forums: ["a7"],
    purchases: [],
  });
});

test("inboxCategories: a message sits in EVERY category its labels mark (Gmail multi-tabs one message)", () => {
  // Gmail marks one message both personal and notification (a receipt alert in Primary) and lists it
  // under both tabs, so it lands in both primary and updates.
  const out = inboxCategories([
    { hex: "a1", labels: ["^smartlabel_social", "^smartlabel_promo"] },
    { hex: "a2", labels: ["^smartlabel_personal", "^smartlabel_notification"] },
  ]);
  assert.deepEqual(out.categories.social, ["a1"]);
  assert.deepEqual(out.categories.promotions, ["a1"]);
  assert.deepEqual(out.categories.primary, ["a2"]);
  assert.deepEqual(out.categories.updates, ["a2"]);
});

test("inboxCategories: a purchase marker lands under purchases", () => {
  const out = inboxCategories([{ hex: "a1", labels: ["^smartlabel_purchases"] }]);
  assert.deepEqual(out.categories.purchases, ["a1"]);
});

test("inboxCategories: categoryShapes tallies every category-looking id, even an unknown family", () => {
  const out = inboxCategories([
    { hex: "a1", labels: ["^i", "^smartlabel_promo"] },
    { hex: "a2", labels: ["^smartlabel_promo"] },
    { hex: "a3", labels: ["^sq_ig_i_social"] },
    // An id Bento does not map yet must still surface in the diag so the real string is confirmed...
    { hex: "a4", labels: ["^smartlabel_newfangled"] },
  ]);
  assert.deepEqual(out.categoryShapes, {
    "^smartlabel_promo": 2,
    "^sq_ig_i_social": 1,
    "^smartlabel_newfangled": 1,
  });
  // ...while an unmapped id adds no category membership.
  assert.deepEqual(out.categories,
    { primary: [], social: ["a3"], promotions: ["a1", "a2"], updates: [], forums: [], purchases: [] });
});

test("inboxCategories: empty, missing, or malformed input is safe and never throws", () => {
  assert.deepEqual(inboxCategories([]).categories,
    { primary: [], social: [], promotions: [], updates: [], forums: [], purchases: [] });
  assert.deepEqual(inboxCategories([]).categoryShapes, {});
  assert.deepEqual(inboxCategories(undefined).categoryShapes, {});
  // A cell missing hex or labels is skipped, not a crash.
  const out = inboxCategories([{ labels: ["^smartlabel_promo"] }, { hex: "a1" }, null]);
  assert.deepEqual(out.categories.promotions, []); // no hex -> not added to a category
  assert.deepEqual(out.categoryShapes, { "^smartlabel_promo": 1 }); // but still tallied
});

const { gmailScrapeCounts, gmailCountOutcome } = require("../../extension/chrome/content.js");
const { actionLabels } = require("../../extension/chrome/content.js");

// --- actionLabels: the Gmail system-label edits each mirrored action makes ----------------------
test("actionLabels: Report spam adds ^s and drops the thread from the inbox (^i, ^t_z)", () => {
  assert.deepEqual(actionLabels.spam, { add: ["^s"], remove: ["^i", "^t_z"] });
});

test("actionLabels: archive and trash are unchanged by the spam addition", () => {
  assert.deepEqual(actionLabels.archive, { add: [], remove: ["^i"] });
  assert.deepEqual(actionLabels.trash, { add: ["^k"], remove: ["^i", "^t_z"] });
});

// --- gmailScrapeCounts: make silently dropped Gmail rows visible -------------------------------
// Gmail's list scrape used to `continue` past rows with no subject+sender and past rows that threw,
// with no count -- so selector/parse drift that quietly dropped mail was invisible. The scrape now
// seeds a zeroed tally (gmailScrapeCounts) and folds each row's content-free outcome in place
// (gmailCountOutcome) into the seen/parsed/skipped counts the gmail-id-recovery diag carries -- no
// per-row array. It mirrors the chat scrapers' "failures" counter. `tally` replays a sequence of
// outcomes through the same two calls the scrape loop makes, so the tests exercise the real path.
function tally(outcomes) {
  const counts = gmailScrapeCounts();
  (Array.isArray(outcomes) ? outcomes : []).forEach(function (o) { gmailCountOutcome(counts, o); });
  return counts;
}

test("gmailScrapeCounts: counts rows seen, parsed, and skipped by coarse reason", () => {
  // A scrape that kept three rows, dropped two for no subject+sender, and one that threw.
  const counts = tally([
    "parsed", "parsed",
    "no_subject_or_sender",
    "parsed",
    "malformed_row",
    "no_subject_or_sender",
    "draft",
  ]);
  assert.deepEqual(counts, {
    seen: 7,
    parsed: 3,
    skipped: 4,
    skipped_no_subject_or_sender: 2,
    skipped_malformed_row: 1,
    skipped_draft: 1,
  });
  // seen == parsed + skipped, always: no row is both kept and dropped or neither.
  assert.equal(counts.seen, counts.parsed + counts.skipped);
});

test("gmailScrapeCounts: an all-good scrape reports zero skipped", () => {
  const counts = tally(["parsed", "parsed", "parsed"]);
  assert.equal(counts.seen, 3);
  assert.equal(counts.parsed, 3);
  assert.equal(counts.skipped, 0);
  assert.equal(counts.skipped_no_subject_or_sender, 0);
  assert.equal(counts.skipped_malformed_row, 0);
});

test("gmailScrapeCounts: a drop with an unrecognised reason still counts as skipped", () => {
  // Drift that invents a new skip reason must still move the total `skipped`, even without a named
  // bucket, so the signal is never lost.
  const counts = tally(["parsed", "unparseable_id"]);
  assert.equal(counts.seen, 2);
  assert.equal(counts.parsed, 1);
  assert.equal(counts.skipped, 1);
  assert.equal(counts.skipped_no_subject_or_sender, 0);
  assert.equal(counts.skipped_malformed_row, 0);
});

test("gmailScrapeCounts: the tally is counts-only -- no content can leak into the diag", () => {
  // Even if a caller were to pass a subject or address as an "outcome", the result is numbers only:
  // the function never echoes its input, so no name, address, id or message text can ride into the diag.
  const counts = tally(["parsed", "sensitive@example.com", "Re: secret subject"]);
  assert.deepEqual(Object.keys(counts).sort(), [
    "parsed", "seen", "skipped", "skipped_draft", "skipped_malformed_row", "skipped_no_subject_or_sender",
  ]);
  Object.values(counts).forEach(function (v) { assert.equal(typeof v, "number"); });
  assert.equal(counts.seen, 3);
  assert.equal(counts.skipped, 2); // the two unknown tokens counted as skipped, not stored
});

test("gmailScrapeCounts: empty, missing, or non-array input is safe and never throws", () => {
  const zero = { seen: 0, parsed: 0, skipped: 0, skipped_no_subject_or_sender: 0, skipped_malformed_row: 0, skipped_draft: 0 };
  assert.deepEqual(tally([]), zero);
  assert.deepEqual(tally(undefined), zero);
  assert.deepEqual(tally(null), zero);
  assert.deepEqual(tally("not-an-array"), zero);
});

test("gmailCountOutcome: folds a row in place and returns the same object (no per-row array)", () => {
  const counts = gmailScrapeCounts();
  const same = gmailCountOutcome(counts, "parsed");
  assert.equal(same, counts, "increments the caller's object in place rather than allocating");
  gmailCountOutcome(counts, "no_subject_or_sender");
  assert.deepEqual(counts, {
    seen: 2, parsed: 1, skipped: 1, skipped_no_subject_or_sender: 1, skipped_malformed_row: 0, skipped_draft: 0,
  });
});

const { bodyLanded } = require("../../extension/chrome/content.js");

// --- bodyLanded: the "did the typed body reach the compose" check -----------------------------
// The live bug (a2809): a reply reported "body did not land in the compose" because the insert left
// no caret in the editor. The insert now tries three paths and uses this check to pick a fallback;
// fillCompose uses the same check to report the failure, so both agree on what "landed" means.
test("bodyLanded: an empty or whitespace body always counts as landed (nothing to type)", () => {
  assert.equal(bodyLanded("", "whatever Gmail shows"), true);
  assert.equal(bodyLanded("   \n ", ""), true);
  assert.equal(bodyLanded(undefined, ""), true);
});

test("bodyLanded: true only when the body's first chunk appears in what the editor shows", () => {
  assert.equal(bodyLanded("Hello Scott, here is the update", "Hello Scott, here is the update\n> quoted"), true);
  assert.equal(bodyLanded("Hello Scott, here is the update", ""), false);
  assert.equal(bodyLanded("Hello Scott, here is the update", "> quoted original only"), false);
});

test("bodyLanded: matches on the leading 24 chars, tolerating editor reflow of the tail", () => {
  const body = "This is the first sentence and then a lot more text that Gmail may rewrap.";
  assert.equal(bodyLanded(body, "This is the first senten"), true, "first 24 chars present");
  assert.equal(bodyLanded(body, "This is the first se"), false, "truncated before 24 chars");
});

const { gmailSearchHash } = require("../../extension/chrome/content.js");

// --- gmailSearchHash: the fallback search when a reply target's list row isn't drawn -----------
// Gmail no longer opens a conversation from a legacy-hex hash, so a reply clicks the list row; when
// the row isn't rendered we search by subject and click the result row whose legacy id matches.
test("gmailSearchHash: builds an exact-subject Gmail search hash", () => {
  assert.equal(gmailSearchHash("Hello there"), "#search/" + encodeURIComponent('subject:"Hello there"'));
});

test("gmailSearchHash: no subject means no search (empty string, not a bare search)", () => {
  assert.equal(gmailSearchHash(""), "");
  assert.equal(gmailSearchHash("   "), "");
  assert.equal(gmailSearchHash(undefined), "");
});

test("gmailSearchHash: strips quotes so they can't break out of the subject phrase", () => {
  assert.equal(gmailSearchHash('a "quoted" word'), "#search/" + encodeURIComponent('subject:"a quoted word"'));
});

const { pickControl } = require("../../extension/chrome/content.js");

// --- pickControl: match reply/reply-all/forward by text, not Gmail's unstable class letters -------
// Live finding (a2821): on a one-recipient thread the footer is Reply + Forward (no Reply all), and
// the bk* class letter that used to mean "Reply all" is Forward there. Match on visible text instead.
const SELF_THREAD = [{ text: "Reply", aria: "" }, { text: "Forward", aria: "" }];
const FULL_THREAD = [{ text: "Reply", aria: "" }, { text: "Reply all", aria: "" }, { text: "Forward", aria: "" }];

test("pickControl: forward matches the Forward control, not whatever is second", () => {
  assert.deepEqual(pickControl(SELF_THREAD, "forward"), { index: 1, kind: "forward", fallback: false });
  assert.deepEqual(pickControl(FULL_THREAD, "forward"), { index: 2, kind: "forward", fallback: false });
});

test("pickControl: reply never grabs 'Reply all' (exact text, not a prefix)", () => {
  assert.deepEqual(pickControl(FULL_THREAD, "reply"), { index: 0, kind: "reply", fallback: false });
  assert.deepEqual(pickControl(FULL_THREAD, "reply_all"), { index: 1, kind: "reply_all", fallback: false });
});

test("pickControl: reply_all falls back to Reply when there is no Reply all control (one recipient)", () => {
  assert.deepEqual(pickControl(SELF_THREAD, "reply_all", true), { index: 0, kind: "reply", fallback: true });
});

test("pickControl: reply_all to several people never quietly becomes Reply", () => {
  assert.deepEqual(pickControl(SELF_THREAD, "reply_all", false), { index: -1, kind: "reply_all", fallback: false });
});

test("pickControl: no match returns index -1 (caller reports honestly)", () => {
  assert.deepEqual(pickControl([{ text: "Archive", aria: "" }], "forward"), { index: -1, kind: "forward", fallback: false });
  assert.deepEqual(pickControl([], "reply"), { index: -1, kind: "reply", fallback: false });
});

test("pickControl: aria-label is honoured when a layout sets one, case-folded", () => {
  assert.deepEqual(pickControl([{ text: "", aria: "Forward" }], "forward"), { index: 0, kind: "forward", fallback: false });
});

test("pickControl: the last text match wins (footer controls sit after per-message ones)", () => {
  const dupes = [{ text: "Reply", aria: "" }, { text: "Reply", aria: "" }, { text: "Forward", aria: "" }];
  assert.deepEqual(pickControl(dupes, "reply"), { index: 1, kind: "reply", fallback: false });
});

const { confirmMutate, gmailWindowQuery, gmailFolders, draftHtml, sameText, recipients, mailtoLink, sendProblem, fitSource } = require("../../extension/chrome/content.js");

// --- confirmMutate: whole-conversation Gmail actions (a2821 / GL-05) ---------
// Gmail applies a label change only to the message ids named, so an archive must name EVERY message
// of the thread (fetched fresh), and the confirm must prove the change on every one.

test("confirmMutate archive: not done while ANY named message still carries ^i", () => {
  const change = { add: [], remove: ["^i"] };
  assert.equal(confirmMutate(["m1", "m2"], change, [{ hex: "m1", labels: [] }, { hex: "m2", labels: ["^i"] }]).ok, false);
  assert.equal(confirmMutate(["m1", "m2"], change, [{ hex: "m1", labels: [] }, { hex: "m2", labels: [] }]).ok, true);
});

test("confirmMutate: a read that doesn't hold the thread is never a pass", () => {
  assert.equal(confirmMutate(["m1"], { add: [], remove: ["^i"] }, []).ok, false);
  assert.equal(confirmMutate(["m1"], { add: ["^t"], remove: [] }, [{ hex: "other", labels: ["^t"] }]).ok, false);
});

test("confirmMutate: mail that arrived after the change was sent can't fail it", () => {
  const after = [{ hex: "m1", labels: [] }, { hex: "new", labels: ["^i", "^u"] }];
  assert.equal(confirmMutate(["m1"], { add: [], remove: ["^i"] }, after).ok, true);
});

test("confirmMutate: an added label must be on every received message", () => {
  const change = { add: ["^t"], remove: [] };
  assert.equal(confirmMutate(["m1", "m2"], change, [{ hex: "m1", labels: ["^t"] }, { hex: "m2", labels: ["^t"] }]).ok, true);
  assert.equal(confirmMutate(["m1", "m2"], change, [{ hex: "m1", labels: ["^t"] }, { hex: "m2", labels: [] }]).ok, false);
});

test("confirmMutate: Scott's own sent copy may lack an added label, but not every message", () => {
  const change = { add: ["^u"], remove: [] };
  assert.equal(confirmMutate(["m1", "m2"], change, [{ hex: "m1", labels: ["^u"] }, { hex: "m2", labels: ["^f"] }]).ok, true);
  assert.equal(confirmMutate(["m2"], change, [{ hex: "m2", labels: ["^f"] }]).ok, false);
});

test("gmailWindowQuery: the minute around the time a Gmail id carries, trash and spam named", () => {
  const sec = Math.floor(Number(BigInt("0x1a2c43cf139689bc") >> 20n) / 1000);
  assert.equal(gmailWindowQuery("1a2c43cf139689bc"), `(in:anywhere OR in:trash OR in:spam) after:${sec - 60} before:${sec + 60}`);
  assert.equal(new Date(sec * 1000).getUTCFullYear(), 2026);
  assert.equal(gmailWindowQuery("not-an-id"), "");
  assert.equal(gmailWindowQuery(""), "");
});

test("gmailFolders: a message's folders come from its own labels, and none is an answer", () => {
  assert.deepEqual(gmailFolders([
    { hex: "a", labels: ["^all", "^s"] }, { hex: "b", labels: ["^k", "^f"] }, { hex: "c", labels: ["^i", "^x_3"] },
  ]), { a: ["Spam"], b: ["Trash", "Sent"], c: [] });
});

test("draftHtml: text stays text, so nothing in a reply can become markup in Gmail", () => {
  assert.equal(draftHtml('a & <img src=x onerror="y">\r\n\r\nb'),
    '<div dir="ltr"><div>a &amp; &lt;img src=x onerror="y"&gt;</div><div><br></div><div>b</div></div>');
  assert.equal(draftHtml(""), '<div dir="ltr"><div><br></div></div>');
});

test("sameText: line breaks and spacing don't matter, words do", () => {
  assert.ok(sameText("One\n\ntwo ", "One two"));
  assert.ok(!sameText("One two", "One two three")); // his added words are never taken for Bento's
});

test("recipients: each address once, and nothing at all when an entry isn't one", () => {
  assert.deepEqual(recipients('"Lee, Kim" <kim@example.com>, bob@example.com; Bob <BOB@example.com>,'), ["kim@example.com", "bob@example.com"]);
  assert.deepEqual(recipients('"not@this.one" <ann@example.com>'), ["ann@example.com"]);
  assert.deepEqual(recipients(" "), []);
  for (const line of ["Kim", "ann@example.com, Kim", "ann@", "ann@example.com bob@example.com", "Ann <>"]) assert.equal(recipients(line), null);
});

test("mailtoLink: everyone is in a field Gmail decodes, and no address or subject can add a field", () => {
  const link = mailtoLink({ to: '"Lee, Kim" <kim+a&bcc=eve@example.com>, o\'neil@example.com', cc: "Cy <cy@example.com>", subject: "A&B? #1 +é&bcc=eve@example.com" });
  assert.ok(link.startsWith("mailto:?to=")); // Gmail drops a person named before the "?" in encoded form
  const fields = [...new URLSearchParams(link.slice("mailto:?".length).replace(/\+/g, "%2B"))];
  assert.deepEqual(fields, [["to", "kim+a&bcc=eve@example.com,o'neil@example.com"], ["cc", "cy@example.com"], ["subject", "A&B? #1 +é&bcc=eve@example.com"]]);
  assert.equal(mailtoLink({ to: "ann@example.com", cc: "", subject: "" }), "mailto:?to=ann%40example.com&subject=");
  assert.equal(mailtoLink({ to: "Kim", cc: "" }), "");
});

test("sendProblem: only exactly the people and the subject Bento shows may be sent", () => {
  const draft = { to: "Ann <ann@example.com>", cc: "bob@example.com, cy@example.com", subject: "Re: Plans" };
  const ok = { to: ["Ann@example.com"], cc: ["cy@example.com", "bob@example.com"], bcc: [], subject: "Re:  Plans" };
  assert.equal(sendProblem(draft, ok), "");
  for (const off of [{ to: [] }, { to: ["ann@example.com", "eve@example.com"] }, { cc: ["bob@example.com"] }, { bcc: ["eve@example.com"] }]) {
    assert.match(sendProblem(draft, { ...ok, ...off }), /aren't the ones Bento shows/);
  }
  for (const box of ["to", "cc", "bcc"]) assert.match(sendProblem(draft, { ...ok, [box]: null }), /couldn't read/);
  assert.notEqual(sendProblem({ ...draft, cc: "Kim" }, ok), "");
  for (const subject of [null, "", "Re: Plan"]) assert.match(sendProblem(draft, { ...ok, subject }), /subject in Gmail isn't/);
});

test("fitSource: a message too big for Bento loses its biggest files' contents, never its text or their names", () => {
  const file = (name, lines) => `--b\r\nContent-Disposition: attachment; filename="${name}"\r\n\r\n` + ("A".repeat(76) + "\r\n").repeat(lines) + "QUJD\r\n";
  const eml = "Subject: s\r\n\r\n--b\r\n\r\nThe words\r\n" + file("big.mov", 200) + file("small.pdf", 20) + "--b--";
  const size = (s) => Buffer.byteLength(JSON.stringify(s));
  assert.equal(fitSource(eml, size(eml)), eml);
  const cut = fitSource(eml, size(eml) - 1);
  assert.equal(cut, eml.replace(("A".repeat(76) + "\r\n").repeat(200) + "QUJD\r\n", ""));
  const least = fitSource(eml, 400);
  assert.ok(size(least) <= 400 && /The words/.test(least) && /big\.mov/.test(least) && /small\.pdf/.test(least) && !/AAAA/.test(least));
  assert.equal(fitSource("words ".repeat(200), 400), ""); // all text: nothing to leave out
});

const { labelIds } = require("../../extension/chrome/content.js");

// --- labelIds: the before/after Gmail labels an action reports, ids only -----------------------
// An action's outcome carries the label ids each message of the conversation had before and after the
// try, so the server can keep them. The helper is the single filter: it keeps ONLY label ids (a caret
// then non-space), so no subject, name or address can ride into the report. Keyed by message hex.
test("labelIds: keeps only label ids per message hex, never a subject, name or address", () => {
  const out = labelIds([
    { hex: "m1", labels: ["^i", "^x_3", "bob@example.com", "Re: secret subject", "^"] },
    { hex: "m2", labels: ["^t_z"] },
  ]);
  assert.deepEqual(out, { m1: ["^i", "^x_3"], m2: ["^t_z"] }); // the address, the subject and a bare "^" are gone
});

test("labelIds: a message carrying no label id maps to an empty array", () => {
  assert.deepEqual(labelIds([{ hex: "m1", labels: ["Promotions"] }]), { m1: [] });
});

test("labelIds: drops an over-long token and a token with a space, keeps a normal id", () => {
  const long = "^" + "x".repeat(81); // 81 chars past the caret -> over the 80 cap
  assert.deepEqual(labelIds([{ hex: "m1", labels: ["^x_9", long, "^has space"] }]), { m1: ["^x_9"] });
});

test("labelIds: empty, missing, or malformed input is safe and never throws", () => {
  assert.deepEqual(labelIds([]), {});
  assert.deepEqual(labelIds(undefined), {});
  // A cell with no hex is skipped; one with no labels maps to an empty array; null is skipped.
  assert.deepEqual(labelIds([null, { labels: ["^i"] }, { hex: "m1" }]), { m1: [] });
});

const { gmailCanReact } = require("../../extension/chrome/content.js");

test("gmailCanReact: true only when the scope shows Gmail's Add-reaction button (a2850 S21)", () => {
  const withButton = { querySelector: (sel) => (sel === 'button[aria-label="Add reaction"]' ? {} : null) };
  const without = { querySelector: () => null };
  assert.equal(gmailCanReact(withButton), true);
  assert.equal(gmailCanReact(without), false); // group mail greys it -> no button -> B7 greyed
  assert.equal(gmailCanReact(null), false); // a missing scope never throws
});
