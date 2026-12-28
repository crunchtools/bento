/*
 * Bento unified inbox — plain JS, no framework, no build step.
 *
 * Security note: every value that originates from email (from_name,
 * from_address, subject, snippet, body_text, body_html, date, account, label
 * names/paths/colours, settings strings) is treated as hostile. We only ever
 * place it in the DOM via textContent (the el(...) helper) or as a value set on
 * a DOM *property* (never innerHTML, never raw into a style/CSS). body_html is
 * deliberately NOT rendered.
 *
 * A label's `color` came from Gmail and is attacker-influenced, so it is never
 * injected into the DOM or CSS raw: colourVariant() maps it to one of a fixed
 * allowlist of PatternFly label colour classes (by hue when it is a strict
 * #rrggbb, otherwise by hashing the label's path). See labelChip().
 *
 * Layout: a Gmail-style app built on PatternFly components. A left pane (Inbox,
 * then a nested label tree, then Drafts and Archive) and a compact thread list
 * sit side by side on wide screens; on narrow screens the pane collapses into a
 * slide-in drawer behind the masthead hamburger. Opening a thread, settings, or
 * the label picker takes over the screen on phone and becomes a sheet/modal on
 * desktop; overlays nest (the picker can open over the detail).
 */

// Pure, DOM-free source/kind helpers at module scope (outside the IIFE), exported under the node
// guard so tests/js can cover them like the extension modules.
//
// A "chat" source is a conversation mirror (Slack, Google Messages, Facebook Messenger), not mail:
// own-message detection by the 'self' sender, the Original tab by default, and the same vocabulary
// tags a message's `source` and an account's `kind`. The thread view itself is drawn the same email
// shape for every source (one sender header with a "to …" line, same layout, same toolbar); this
// predicate only decides the few things a chat mirror genuinely lacks (an email address, a subject).
function bentoIsChatSource(sourceOrKind) {
  return sourceOrKind === "slack" || sourceOrKind === "messages" || sourceOrKind === "messenger";
}

// Whether Bento can send into a source. The only real capability split in the thread view: Gmail and
// Slack take a reply/draft (Slack posts it into the thread via the Slack tab), while Google Messages
// and Facebook Messenger are read-only mirrors Bento never texts into. Everything presentational is
// identical regardless.
function bentoSourceCanSend(sourceOrKind) {
  return sourceOrKind !== "messages" && sourceOrKind !== "messenger";
}

// The human label for an account kind, shown in Settings and the connectors list.
function bentoAccountKindLabel(kind) {
  if (kind === "slack") return "Slack";
  if (kind === "messages") return "Messages";
  if (kind === "messenger") return "Messenger";
  return "Gmail";
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    isChatSource: bentoIsChatSource,
    sourceCanSend: bentoSourceCanSend,
    accountKindLabel: bentoAccountKindLabel,
  };
}
