// drivers.js — the one table the worker reads for every source: how its tab is matched, which scripts
// run in it, how it is pinged and kept awake, and how a tab URL reduces to the account it belongs to.
// Loaded by background.js with importScripts, and required by node:test; pure, no chrome.* calls.
//
// Every value here is today's behaviour made declarative, so background.js stops naming sources one by
// one (a five-entry tab table, a script ladder, per-platform `if`s in the tab keeper). Adding a source,
// or changing how one is recovered, is a change here, not in the worker. A test pins the table to
// manifest.json so the two cannot drift.
//
// wake policy, per driver:
//   tries         how many times in a row to load a sleeping tab again before leaving it (Gmail: one,
//                 because tabs that loaded on their own once got the account locked; Messages: none).
//   reloadFrozen  whether a frozen tab that stopped answering may be reloaded (Slack only: it saves the
//                 composer as a draft, so nothing typed is lost; the others are only logged).
//   reattachOnly  recover a tab only by putting its scripts back, never by reloading (Google Messages:
//                 a reload can evict the phone pairing, #46).
//   keepRunning   whether to tell the kept tab to hold itself awake (every source but Google Messages).
//   openTab       whether Bento may open the account's stored URL when no tab for it is open (every
//                 source but Google Messages; the open itself, capped and backed off, arrives in S9b).
//   openCap       attempts before Bento gives up opening and waits for a person.
//   openBackoffMs the first wait between opens; each further wait at least doubles.
// reloadOnUpdate  whether an open tab is reloaded after a new build to replace its orphaned scripts
//                 (every source but Google Messages, which is re-attached in place instead). NB: after
//                 a2998 the update path no longer reloads -- it re-injects scripts in place for every
//                 source (see background.js refreshOpenTabs) -- so this flag now only records the old
//                 intent; the integration head re-adds a narrow reload exception on top.
// scripts         the ISOLATED-world content scripts the worker (re-)injects to drive the tab.
// pageScripts     the MAIN-world page scripts the manifest loads at document_start (Gmail's sync bridge,
//                 LinkedIn's GraphQL observer). The page's window survives an extension update, so these
//                 are re-injected in place on update (world:"MAIN") to replace the orphaned copy without a
//                 reload -- the guard in each is build-aware so the fresh copy supersedes the old one
//                 (a2998). A source with no MAIN-world page script declares []. When search-mode.js
//                 (a2979-3) is ported, add it to the Messenger and LinkedIn pageScripts here.
// account         how a tab is tied to an account: "address" (Gmail, from the page), "url" (Slack, the
//                 workspace in the tab's address) or "fixed" (the one chat account named in fixedAccount).
// accountUrlOf    reduces a tab URL to the account URL it belongs to, carrying no conversation or thread
//                 path (constitution P1, P2): Gmail to its mailbox (and popout), Slack to its workspace,
//                 the fixed chat sources to their one messaging page.
// search          how a phrase search of the service's own history reaches this source, or null when the
//                 source has no web message-search: `{ message }` names the content-script message the
//                 worker sends to the tab to run the search. Gmail and Slack reach their own server search;
//                 Google Messages, Messenger and LinkedIn each drive the site's own search UI in the open
//                 tab, read-only, for messages older than Bento's window. A source with no web search at all
//                 declares `search` null, and the UI says "search not available here" from `search === null`
//                 alone -- never a per-source branch.

// Gmail: the mailbox (/mail/u/N) and, separately, a popped-out window (/mail/u/N/d/<id>) each name their
// own tab group, exactly as the keep-awake pass has always grouped them; the #view fragment is dropped.
function bentoGmailAccountUrl(url) {
  const origin = /^https?:\/\/[^/]+/.exec(url || "");
  const path = /\/mail\/u\/\d+(?:\/d\/[^/?#]+)?/.exec(url || "");
  return origin && path ? origin[0] + path[0] + "/" : "";
}

// Slack: the workspace is the account (settled: a2834/#10). Its id is the /client/<T…> the tab's address
// carries; the channel and thread below it are dropped.
function bentoSlackAccountUrl(url) {
  const m = /^(https?:\/\/[^/]+)(\/client\/[A-Za-z0-9]+)?/.exec(url || "");
  if (!m) return "";
  return m[1] + (m[2] ? m[2] + "/" : "/");
}

// Map a ping reply's boolean sign-in proxy to the health vocabulary (S8): "yes"/"no", or "" (unknown) when
// the probe couldn't tell -- no reply, or the field absent. Gmail keeps its own, reading resp.session.
const bentoSignedInProxy = (resp) => (!resp || resp.signedIn == null ? "" : (resp.signedIn ? "yes" : "no"));

const BENTO_DRIVERS = {
  gmail: {
    id: "gmail",
    match: "https://mail.google.com/*",
    scripts: ["common.js", "content.js"],
    pageScripts: ["gmail-sync.js"],
    ping: "BENTO_WHOAMI",
    signedIn: (resp) => (resp ? (resp.session ? "yes" : "no") : ""),
    account: "address",
    fixedAccount: null,
    accountUrlOf: bentoGmailAccountUrl,
    wake: { tries: 1, reloadFrozen: false, reattachOnly: false, keepRunning: true,
            openTab: true, openCap: 5, openBackoffMs: 5 * 60 * 1000 },
    reloadOnUpdate: true,
    search: { message: "BENTO_SEARCH" },
  },
  slack: {
    id: "slack",
    match: "https://app.slack.com/*",
    scripts: ["common.js", "slack-content.js", "slack-api.js"],
    pageScripts: [],
    ping: "BENTO_SLACK_LOOK",
    signedIn: bentoSignedInProxy,
    account: "url",
    fixedAccount: null,
    accountUrlOf: bentoSlackAccountUrl,
    wake: { tries: 3, reloadFrozen: true, reattachOnly: false, keepRunning: true,
            openTab: true, openCap: 5, openBackoffMs: 5 * 60 * 1000 },
    reloadOnUpdate: true,
    search: { message: "BENTO_SEARCH" },
  },
  messages: {
    id: "messages",
    match: "https://messages.google.com/*",
    scripts: ["common.js", "messages-content.js"],
    pageScripts: [],
    ping: null,
    signedIn: null,
    account: "fixed",
    fixedAccount: "messages",
    accountUrlOf: () => "https://messages.google.com/web/",
    wake: { tries: 0, reloadFrozen: false, reattachOnly: true, keepRunning: false, openTab: false },
    reloadOnUpdate: false,
    search: { message: "BENTO_SEARCH" },
  },
  messenger: {
    id: "messenger",
    match: "https://www.messenger.com/*",
    scripts: ["common.js", "messenger-content.js"],
    pageScripts: [],
    ping: "BENTO_MSGR_PROBE",
    signedIn: bentoSignedInProxy,
    account: "fixed",
    fixedAccount: "messenger",
    accountUrlOf: () => "https://www.messenger.com/",
    wake: { tries: 3, reloadFrozen: false, reattachOnly: false, keepRunning: true,
            openTab: true, openCap: 5, openBackoffMs: 5 * 60 * 1000 },
    reloadOnUpdate: true,
    search: { message: "BENTO_SEARCH" },
  },
  linkedin: {
    id: "linkedin",
    match: "https://www.linkedin.com/messaging/*",
    scripts: ["common.js", "linkedin-content.js", "linkedin-actions.js"],
    pageScripts: ["linkedin-graphql.js"],
    ping: "BENTO_LI_LOOK",
    signedIn: bentoSignedInProxy,
    account: "fixed",
    fixedAccount: "linkedin",
    accountUrlOf: () => "https://www.linkedin.com/messaging/",
    wake: { tries: 3, reloadFrozen: false, reattachOnly: false, keepRunning: true,
            openTab: true, openCap: 5, openBackoffMs: 5 * 60 * 1000 },
    reloadOnUpdate: true,
    search: { message: "BENTO_SEARCH" },
  },
};

// The driver whose tab a URL is, or null. Used to pick the scripts to (re-)inject and the policy to apply.
// A driver's host prefix is its match pattern without the trailing `*`.
function bentoDriverForUrl(url) {
  const u = url || "";
  for (const id of Object.keys(BENTO_DRIVERS)) {
    if (u.startsWith(BENTO_DRIVERS[id].match.slice(0, -1))) return BENTO_DRIVERS[id];
  }
  return null;
}

// The driver id an account belongs to, from the table: a fixed-account driver by name, otherwise the
// "address" driver (Gmail, accounts carry an @) or the "url" driver (Slack, a workspace id). This is the
// pre-URL-matching resolver; S5 refines address-vs-url to the account's stored URL.
function bentoDriverIdForAccount(account) {
  for (const id of Object.keys(BENTO_DRIVERS)) {
    if (BENTO_DRIVERS[id].fixedAccount === account) return id;
  }
  const kind = String(account || "").indexOf("@") >= 0 ? "address" : "url";
  return Object.keys(BENTO_DRIVERS).find((id) => BENTO_DRIVERS[id].account === kind) || null;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    BENTO_DRIVERS: BENTO_DRIVERS,
    driverForUrl: bentoDriverForUrl,
    driverIdForAccount: bentoDriverIdForAccount,
  };
}
