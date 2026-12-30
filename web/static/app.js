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
// Slack take a reply/draft through the editor (Slack posts it into the thread via the Slack tab), Google
// Messages has its own message box under the conversation (app-texts.js), and Facebook Messenger is a
// read-only mirror. Everything presentational is identical regardless.
function bentoSourceCanSend(sourceOrKind) {
  return sourceOrKind !== "messages" && sourceOrKind !== "messenger";
}

// Why Bento can't do ``control`` ("reply" or "react") on a message from this source, or "" when it can or
// the source has no such thing. The reader greys the control and shows this, so a control that can't work
// says why instead of vanishing or swallowing the click.
function bentoControlReason(source, control) {
  if (source !== "messages") return "";
  if (control === "reply") return "Bento can't reply to one particular text yet; use the box below";
  if (control === "react") return "Bento can't add Google Messages reactions yet";
  return "";
}

// The human label for an account kind, shown in Settings and the connectors list.
function bentoAccountKindLabel(kind) {
  if (kind === "slack") return "Slack";
  if (kind === "messages") return "Messages";
  if (kind === "messenger") return "Messenger";
  return "Gmail";
}

// The uppercase initial for Scott's OWN message avatars, by the self_avatar setting. `source` is
// "name" (his name from his sent-Gmail identity -- NOT an account display_name, which is an account
// label like "Personal Gmail"; the default, so his name -> "S"), "username" (from the account address's
// local part), or "manual" (the typed `letter`). A blank manual letter falls back to the name. `identityName`
// and `address` are his identity (see Store.self_identity). Returns a single uppercase character ("?"
// when nothing usable is given). Pure and DOM-free so tests can cover it.
function bentoSelfInitial(source, letter, identityName, address) {
  if (source === "manual") {
    const typed = String(letter == null ? "" : letter).trim();
    if (typed) return typed.charAt(0).toUpperCase();
    // blank manual letter -> fall back to the name
  }
  const addr = String(address == null ? "" : address).trim();
  const name = String(identityName == null ? "" : identityName).trim();
  const basis = source === "username"
    ? (addr.split("@")[0] || addr)
    : (name || addr.split("@")[0] || addr);
  return (basis.replace(/^[^A-Za-z0-9]+/, "").charAt(0) || "?").toUpperCase();
}

// The avatar initial's text colour for a #rrggbb background, picked so it stays readable: compare the
// WCAG contrast of near-black vs white text against the background and take the higher. A white account
// colour (Messenger) thus gets dark text instead of the old invisible white-on-white. A non-hex
// background returns white (the per-sender hues are all dark enough). Pure and DOM-free so tests can
// cover it.
function bentoAvatarTextColor(bg) {
  const hex = typeof bg === "string" ? bg.trim() : "";
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return "#fff";
  function lum(h) {
    const chans = [h.slice(1, 3), h.slice(3, 5), h.slice(5, 7)].map(function (p) {
      const c = parseInt(p, 16) / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * chans[0] + 0.7152 * chans[1] + 0.0722 * chans[2];
  }
  const L = lum(hex);
  const contrastWhite = 1.05 / (L + 0.05);
  const contrastDark = (L + 0.05) / (lum("#1f1f1f") + 0.05);
  return contrastDark > contrastWhite ? "#1f1f1f" : "#fff";
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    isChatSource: bentoIsChatSource,
    sourceCanSend: bentoSourceCanSend,
    controlReason: bentoControlReason,
    accountKindLabel: bentoAccountKindLabel,
    selfInitial: bentoSelfInitial,
    avatarTextColor: bentoAvatarTextColor,
  };
}
