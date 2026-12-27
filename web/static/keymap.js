// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure keyboard-shortcut and swipe decision logic for Bento's list — no DOM, so it can be unit-tested
// in node. The browser loads it as a <script> (exposes window.BentoKeymap); node require()s it.
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.BentoKeymap = api;
})(typeof self !== "undefined" ? self : this, function () {
  // Gmail's shortcut set, shown in the "?" help overlay (label, keys).
  var HELP = [
    ["j / k", "Next / previous conversation"],
    ["o or Enter", "Open conversation"],
    ["u", "Back to the list"],
    ["e", "Archive"],
    ["#", "Delete"],
    ["r / a / f", "Reply / reply all / forward"],
    ["c", "Compose"],
    ["l / v", "Label / move"],
    ["s", "Star"],
    ["x", "Select"],
    ["Shift+I / Shift+U", "Mark read / unread"],
    ["/", "Search"],
    ["g then i", "Go to Inbox"],
    ["g then a", "Go to All mail"],
    ["?", "This help"],
  ];

  // Map a keydown to an intent, or null when it is not a shortcut. Pure: the caller is responsible for
  // suppressing this while an input is focused and for providing ``ctx.pendingG`` (true just after a
  // bare "g"). Any modifier (ctrl/meta/alt) means "not a shortcut" — only Shift participates (for the
  // Shift+I / Shift+U read/unread combos, which arrive as the uppercase e.key "I"/"U").
  function keyToAction(e, ctx) {
    ctx = ctx || {};
    if (e.ctrlKey || e.metaKey || e.altKey) return null;
    var k = e.key;
    if (ctx.pendingG) {
      if (k === "i") return { type: "goto", where: "inbox" };
      if (k === "a") return { type: "goto", where: "allmail" };
      return { type: "cancelG" }; // any other key ends the g-prefix without acting
    }
    switch (k) {
      case "g": return { type: "startG" };
      case "?": return { type: "help" };
      case "/": return { type: "search" };
      case "j": return { type: "cursor", delta: 1 };
      case "k": return { type: "cursor", delta: -1 };
      case "o": return { type: "open" };
      case "Enter": return { type: "open" };
      case "u": return { type: "back" };
      case "e": return { type: "action", verb: "archive" };
      case "#": return { type: "action", verb: "trash" };
      case "r": return { type: "compose", kind: "reply" };
      case "a": return { type: "compose", kind: "reply_all" };
      case "f": return { type: "compose", kind: "forward" };
      case "c": return { type: "compose", kind: "compose" };
      case "l": return { type: "label" };
      case "v": return { type: "move" };
      case "s": return { type: "action", verb: "star" };
      case "x": return { type: "select" };
      case "I": return { type: "action", verb: "read" };   // Shift+i
      case "U": return { type: "action", verb: "unread" }; // Shift+u
      default: return null;
    }
  }

  // Which action a swipe in ``direction`` ("left"/"right") performs, from the per-direction setting.
  // Values: "archive" (Gmail's default), "trash" (Delete), "read" (Mark read), "none". Anything
  // unrecognised falls back to "archive".
  var SWIPE_ACTIONS = ["archive", "moveto", "trash", "read", "none"];
  function swipeAction(direction, cfg) {
    cfg = cfg || {};
    var v = direction === "left" ? cfg.left : cfg.right;
    if (v == null) return "archive";
    return SWIPE_ACTIONS.indexOf(v) >= 0 ? v : "archive";
  }

  return { keyToAction: keyToAction, swipeAction: swipeAction, HELP: HELP, SWIPE_ACTIONS: SWIPE_ACTIONS };
});
