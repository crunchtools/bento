// Bento web app — the one feedback vocabulary (#121 step 2). Pure, source-blind primitives that turn the
// op feed (/api/sync `ops`, keyed by client_key) into the four states every action wears the same way on
// every platform: in Bento, pending, synced, failed. There are exactly two glyphs, the ring and the dot,
// and the platform is always named by its descriptor label -- never by a source id, never by message text.
//
// These functions return plain descriptors, not DOM: the row/thread/toast rendering (step 4) reads them.
// That keeps the vocabulary pure and node-testable, and keeps every "if (source === …)" out of it.
"use strict";

const BENTO_SYNCED_FADE_MS = 300; // the pending ring fades out over this once the platform confirms
const BENTO_IN_PLATFORM_MS = 2000; // the muted "In <Platform>" / "Sent" shows for this, then clears

// The one op that decides a row's look. An op's `targets` are thread ids; a bento-tier action is
// Bento-local -- it never waits on or is refused by a platform, so it is never a ring or a dot (#121).
// When several ops target the row, a failure shows over a pending one, and a pending one over a just-
// confirmed one. Returns null when nothing visible targets the row.
function bentoOpForRow(row, ops) {
  const id = row && row.thread_id;
  if (!id || !ops) return null;
  const rank = { failed: 3, held: 2, queued: 2, done: 1 };
  let best = null;
  Object.keys(ops).forEach(function (key) {
    const op = ops[key];
    if (!op || op.tier === "bento" || (op.targets || []).indexOf(id) < 0) return;
    if (best === null || (rank[op.state] || 0) > (rank[best.state] || 0)) best = op;
  });
  return best;
}

// THE pure helper: the on-screen state for a row given the op feed. One of "bento" (default, nothing
// pending), "pending" (held or queued at the platform), "synced" (just confirmed) or "failed" (refused).
function bentoOpState(row, ops) {
  const op = bentoOpForRow(row, ops);
  if (op === null) return "bento";
  if (op.state === "failed") return "failed";
  if (op.state === "done") return "synced";
  return "pending"; // held or queued
}

// How a LIST ROW wears the state: the ring sits where the date is (pending), fades there (synced), or
// gives way to the dot (failed). `caption` is the row's quiet pending line; "" when there is none. A held
// op is waiting for a sleeping/signed-out tab; a queued op is on its way. Both name the platform's label.
function bentoRowFeedback(row, ops, label) {
  const state = bentoOpState(row, ops);
  if (state === "pending") {
    const op = bentoOpForRow(row, ops);
    const caption = op && op.state === "held" ? "Waiting for your " + label + " tab" : "Pending in " + label;
    return { state: state, mark: "ring", fading: false, caption: caption };
  }
  if (state === "synced") return { state: state, mark: "ring", fading: true, caption: "" };
  if (state === "failed") return { state: state, mark: "dot", fading: false, caption: "" };
  return { state: state, mark: null, fading: false, caption: "" };
}

// How the OPEN THREAD wears the state: the header carries the same ring while pending; a confirmed action
// shows a muted "In <Platform>" (a sent message, "Sent") for 2 s; a refusal raises a banner with Try again.
function bentoThreadFeedback(row, ops, label) {
  const state = bentoOpState(row, ops);
  const op = bentoOpForRow(row, ops);
  if (state === "pending") return { state: state, mark: "ring", text: "", banner: null };
  if (state === "synced") {
    const text = op && op.kind === "send" ? "Sent" : "In " + label;
    return { state: state, mark: null, text: text, holdMs: BENTO_IN_PLATFORM_MS, banner: null };
  }
  if (state === "failed") {
    const banner = { text: label + " refused: " + ((op && op.reason) || ""), action: "Try again" };
    return { state: state, mark: "dot", text: "", banner: banner };
  }
  return { state: state, mark: null, text: "", banner: null };
}

// The refused TOAST shape: one per failure (counts, never one per row), naming the platform and the
// driver's fixed reason, offering Put back and Try again, and staying until dismissed. Null unless failed.
function bentoRefusedToast(row, ops, label) {
  if (bentoOpState(row, ops) !== "failed") return null;
  const op = bentoOpForRow(row, ops);
  return {
    text: label + " refused: " + ((op && op.reason) || "") + ". Put back",
    action: "Try again",
    sticky: true,
  };
}

// Node export for unit tests (the browser ignores this and keeps these as shared globals).
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    bentoOpState,
    bentoOpForRow,
    bentoRowFeedback,
    bentoThreadFeedback,
    bentoRefusedToast,
    BENTO_SYNCED_FADE_MS,
    BENTO_IN_PLATFORM_MS,
  };
}
