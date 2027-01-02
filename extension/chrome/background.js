// background.js — Bento service worker and sync coordinator.
//
// Receives scraped batches from the Gmail and Slack content scripts and POSTs
// them to the local Bento container (the worker's own fetch bypasses page CORS).
// Drives the worker-side sync triggers: a periodic alarm and the manual toolbar
// click. The phone-refresh long-poll to /api/sync/wait is DRIVEN by the content
// scripts (common.js), which run in persistent tabs — a worker that both held and
// re-opened the poll would be suspended between cycles, so the container saw no
// connected browser. But the loopback FETCH itself now runs here: Chrome's Local
// Network Access block stops a content script on a public site (linkedin.com) from
// reaching 127.0.0.1, so each sync/wait and sync/handled request is proxied through
// this worker (BENTO_LOOPBACK), which holds host_permissions for the loopback origin
// and is exempt. The content script still drives the loop; the worker holds one wait
// at a time. It stays a lightweight ingest, loopback-proxy and periodic-sweep coordinator.

importScripts("tabpick.js");
importScripts("drivers.js");

"use strict";

const BENTO_URL = "http://127.0.0.1:8765";
const INGEST_PATH = "/api/ingest";
const DIAG_PATH = "/api/diag";
const SOURCES_HEALTH_PATH = "/api/sources/health";
// The only two loopback paths a content script may ask the worker to fetch for it (common.js syncFetch):
// the phone-refresh long-poll and its ack. This allow-list is the security boundary -- the relay must
// never become an open proxy from page script to arbitrary local URLs.
const SYNC_WAIT_PATH = "/api/sync/wait";
const SYNC_HANDLED_PATH = "/api/sync/handled";
const LOOPBACK_ALLOWED_PATHS = [SYNC_WAIT_PATH, SYNC_HANDLED_PATH];
// A tab that never answers BENTO_WHOAMI is left out rather than holding up a drain or a read.
const WHOAMI_TIMEOUT_MS = 5000;
// A liveness ping must answer fast or not at all: a stale content script never replies, so the ping
// only waits long enough for a live one to turn it around.
const PING_TIMEOUT_MS = 2 * 1000;
const INJECT_TIMEOUT_MS = 4 * 1000; // per step of putting a script back; a background tab can be this slow
const INJECT_TRIES = 3;
// How long to wait for a discarded tab reloaded in place to get a page back (status "complete") before the
// caller pings it anyway; a background reload of an already-empty tab loses nothing if it runs on past this (a2976).
const TAB_WAKE_TIMEOUT_MS = 10 * 1000;
const WORKER_STARTED = Date.now(); // reported with a miss: a small age means the worker had just restarted
const INBOX_READ_TIMEOUT_MS = 60 * 1000;

// This build's version, tagged onto every Bento request (?v=) so the server can refuse a stale
// copy. A 426 means "you're outdated" -> reload from disk (the worktree has the new build).
const EXT_V =
  (chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version) || "";

// fetch a Bento path with the version tag; a 426 (outdated) badges and throws (no writes get
// through). The legit worktree copy upgrades via the periodic /api/version check, not here.
async function bentoFetch(path, opts) {
  const url = BENTO_URL + path + (path.indexOf("?") >= 0 ? "&" : "?") + "v=" + encodeURIComponent(EXT_V);
  const res = await fetch(url, opts);
  if (res.status === 426) {
    showBadge("↑", BADGE_ERR_COLOR);
    throw new Error("extension outdated");
  }
  return res;
}

// The same, for a request whose refusal would otherwise look like an empty answer: it is logged, by path and
// status only.
async function bentoFetchNoted(path, opts) {
  const res = await bentoFetch(path, opts);
  if (!res.ok) console.warn("Bento: " + path.split("?")[0] + " answered " + res.status);
  return res;
}

// The causal-ordering stamps the server reads on any post that carries something read from a site (a2985):
// observed_at, the instant the read STARTED, and sent_at, this browser's clock at the POST. The server ages a
// read by sent_at - observed_at and only then lets it overwrite a user action, so a laptop/server clock skew
// can do no harm and a read may never undo an action that came AFTER it. observed_at is set by the content
// script or the read reply and forwarded here untouched (never re-stamped, so a queued or re-sent batch keeps
// its first one); sent_at is added HERE, next to where the body is built, because only the worker knows the
// real POST time. Date.now may be faked in tests.
const ISO_STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
function isoStamp(ms) { return new Date(ms).toISOString(); }
// A forwarded observed_at, or undefined when the message/read carried none, or a value that is not a
// toISOString() stamp (a content script from before this build, or a malformed value). Undefined drops the
// field from the JSON body, and the server treats a read with no observed_at as old -- the safe side. We
// never invent one, because a made-up start time could let a stale read overwrite a newer user action.
function forwardObserved(value) {
  return typeof value === "string" && ISO_STAMP_RE.test(value) ? value : undefined;
}
// {sent_at, observed_at?} to fold into a post body with Object.assign. observed_at is omitted when it is
// absent or malformed (see forwardObserved). The OLDEST observed_at is used when a post merges several reads
// or cached data, so pass that one.
function causalStamps(observedAt) {
  const stamps = { sent_at: isoStamp(Date.now()) };
  const observed = forwardObserved(observedAt);
  if (observed) stamps.observed_at = observed;
  return stamps;
}
// The oldest of several reads' observed_at stamps, for a post built from more than one read (the merged
// gmail-folders post). Ignores absent or malformed values; returns undefined when none is a real stamp, so
// the merged post is forwarded unstamped rather than claiming a start time it can't stand behind.
function oldestObserved(values) {
  let oldest;
  (values || []).forEach(function (value) {
    const v = forwardObserved(value);
    if (v && (oldest === undefined || v < oldest)) oldest = v;
  });
  return oldest;
}

// A content script on a site Chrome's Local Network Access shuts out of 127.0.0.1 (LinkedIn) asks the worker to hold
// its sync long-poll, and its acks, instead: the worker's own fetch is not blocked. Only the two sync paths.
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "BENTO_LOOPBACK") return undefined;
  const path = String(message.path || "");
  if (path.indexOf("/api/sync/wait") !== 0 && path.indexOf("/api/sync/handled") !== 0) return undefined;
  fetch(BENTO_URL + path, { method: message.method === "POST" ? "POST" : "GET" })
    .then(async function (res) { sendResponse({ status: res.status, body: await res.text() }); })
    .catch(function (err) { sendResponse({ error: String((err && err.message) || err) }); });
  return true;
});

const ALARM_NAME = "bento-periodic-sync";
const ALARM_PERIOD_MINUTES = 5;
// Between those, Google Messages alone is looked at every minute, so a new text its page didn't announce still shows
// in Bento in about that time (a2819).
const LOOK_ALARM_NAME = "bento-messages-look";
const LOOK_PERIOD_MINUTES = 1;
const BADGE_CLEAR_MS = 4000;

const HTTP_OK = 200;
const BADGE_OK_COLOR = "#D9480F";
const BADGE_ERR_COLOR = "#C92A2A";

// The host match patterns come from the one driver table (drivers.js), so the worker and the manifest
// cannot drift. Named here too for the many call sites that still query one source's tabs by hand.
const GMAIL_MATCH = BENTO_DRIVERS.gmail.match;
const SLACK_MATCH = BENTO_DRIVERS.slack.match;
// Messages is a DOM source like Slack. It is poked to scrape and reported for tab health, but it is
// NEVER reloaded, orphan-swept or focused: the Messages web client allows one active web session, so
// reloading its tab would risk evicting Scott's pairing (issue #46). So MESSAGES_MATCH joins the
// scrape-poke query only, never refreshOpenTabs or the orphan sweep.
const MESSAGES_MATCH = BENTO_DRIVERS.messages.match;
// Messenger is a DOM source like Slack, but strictly READ-ONLY: it is poked to scrape and reloaded
// on an extension update (so an orphaned old content script is replaced), yet Bento NEVER drives its
// web client -- no archive, no mark-read, no send -- so it is deliberately absent from drainActions.
// Unlike Messages there is no pairing to evict (#46), so reloading its tab is safe, like Slack's.
const MESSENGER_MATCH = BENTO_DRIVERS.messenger.match;
// LinkedIn is read from the data its own page loads, and driven for what Scott does in Bento (onLinkedinTab).
// Like Messenger there is no pairing to evict, so reloading its tab is safe.
const LINKEDIN_MATCH = BENTO_DRIVERS.linkedin.match;

const SETTINGS_PATH = "/api/settings";
const INBOX_TRUTH_PATH = "/api/inbox-truth";
const SLACK_UNREAD_PATH = "/api/slack-unread";
// Each non-primary inbox category's authoritative membership, derived from the same full inbox read.
const CATEGORY_TRUTH_PATH = "/api/category-truth";
// Every inbox category swept from the full read, Primary included: Gmail labels a message with its
// personal marker as well as any other category, and lists one message under every matching tab, so
// Primary is swept and posted like the rest rather than derived as the "no other category" remainder.
const INBOX_CATEGORIES = ["primary", "promotions", "social", "updates", "forums", "purchases"];
// Drafts mirror read-only into Bento's Drafts folder; a full, complete read is the truth for it.
const DRAFTS_TRUTH_PATH = "/api/drafts-truth";
const GMAIL_FOLDERS_PATH = "/api/gmail-folders";
// Label ids: the few labels to learn on a full read, and where the learned ids go.
const GMAIL_LABELS_TO_LEARN_PATH = "/api/gmail-labels/to-learn";
const GMAIL_LABEL_IDS_PATH = "/api/gmail-labels/ids";
const LABEL_LEARN_TIMEOUT_MS = 60000;
// Action mirroring: Bento queues archive/delete/read/unread/star; the worker applies each in
// the owning account's open Gmail tab and reports the result (a failure rolls Bento back).
const ACTIONS_PENDING_ACCOUNTS_PATH = "/api/actions/pending-accounts";
const ACTIONS_PENDING_PATH = "/api/actions/pending";
const ACTIONS_REPORT_PATH = "/api/actions/report";
// A batch of queued actions gets a base allowance plus time per action (one Gmail request each).
const ACTIONS_APPLY_BASE_MS = 30000;
const ACTIONS_APPLY_PER_ACTION_MS = 5000;
// One Google Messages action or reaction: its tab may search the whole conversation list first (a2916).
const MESSAGES_ACTION_MS = 2 * 60 * 1000;
const NO_TAB_ANSWER = "no response from tab";
// Platform phrase search: the user asks Bento to search a service's own history for an exact phrase; the
// worker runs it in the account's tab through the driver's search message and ingests the hits like any batch.
const SEARCH_PENDING_ACCOUNTS_PATH = "/api/search/pending-accounts";
const SEARCH_PENDING_PATH = "/api/search/pending";
const SEARCH_REPORT_PATH = "/api/search/report";
// People search for a new message (LinkedIn): who the service finds for a name Scott typed, for him to pick from.
const PEOPLE_PENDING_PATH = "/api/people/pending";
const PEOPLE_REPORT_PATH = "/api/people/report";
const SEARCH_TIMEOUT_MS = 60000; // a history search of the service can take a while; one per account at a time
// Outbound sends: Bento queues a draft only after Scott's token-gated Send.
const SENDS_PENDING_ACCOUNTS_PATH = "/api/sends/pending-accounts";
const SENDS_PENDING_PATH = "/api/sends/pending";
// Copies of Bento's unsent replies in Gmail's Drafts: their own queue, which never sends anything.
const GMAIL_DRAFTS_ACCOUNTS_PATH = "/api/gmail-drafts/pending-accounts";
const GMAIL_DRAFTS_PENDING_PATH = "/api/gmail-drafts/pending";
const GMAIL_DRAFTS_REPORT_PATH = "/api/gmail-drafts/report";
const GMAIL_DRAFT_TIMEOUT_MS = 60000;
// One Gmail send: open the thread or compose, fill it, send, and wait for Gmail to confirm.
const GMAIL_SEND_TIMEOUT_MS = 60000;
// A Slack send must confirm within this window or be called off (SL-16). Kept under 30s because Chrome may
// stop an idle worker after 30s, which would take this clock with it and strand the draft in 'sending'.
const SLACK_SEND_TIMEOUT_MS = 25000;
// How long a called-off send gets to say which stage it had reached.
const SLACK_CANCEL_GRACE_MS = 1500;
// Slack clears the composer before its own request finishes, so leaving the page at once could drop the
// message: wait this long before returning the tab to where it was. The return itself is capped too.
const SLACK_SETTLE_MS = 2500;
const SLACK_RETURN_TIMEOUT_MS = 10000;
// After a thread was opened in the page, which goes back by itself: until then its address is not where it will be.
const SLACK_BACK_MS = 1000;
// A change asked of Slack directly: a read mark, an archive or a reaction.
const SLACK_ACT_TIMEOUT_MS = 15000;
// A Slack send that had to wait is tried again this soon, not at the next alarm. Under the 30s after which Chrome
// may stop an idle worker.
const SLACK_SEND_AGAIN_MS = 20000;
const SENDS_REPORT_PATH = "/api/sends/report";

const BODIES_PENDING_ACCOUNTS_PATH = "/api/bodies/pending-accounts";
const BODIES_PENDING_PATH = "/api/bodies/pending";
const BODIES_REPORT_PATH = "/api/bodies/report";
const BODIES_WANTED_PATH = "/api/bodies/wanted";
const BODIES_FETCH_TIMEOUT_MS = 180000;
// Room for the request's own wrapping and its list of misses under the server's MAX_BODY_BYTES (40 MB).
const BODIES_REPORT_MAX_BYTES = 39 * 1024 * 1024;

// Sender photos are harvested from users.info during the Slack backfill (BENTO_EMAIL_AVATARS relay)
// and reported here. A per-address lookupByEmail is unavailable to this token type, so the harvest
// is the only source.
const EMAIL_AVATARS_REPORT_PATH = "/api/avatars/email-report";
// The contents of a file on a Slack, LinkedIn or Messenger message, which an ingest answer asked for.
const SLACK_FILES_PATH = "/api/slack-files";
const SLACK_FILE_TIMEOUT_MS = 30000;
const FILE_TRIES = 3; // for one file, for as long as the worker lives
const LOST_FILES_KEY = "bentoFilesLost"; // all but Slack's, in storage.session, as the worker may be stopped between tries
const FILE_MAX_BYTES = 25 * 1024 * 1024; // the server keeps no larger one
const TAB_FILE_TIMEOUT_MS = 40000; // the LinkedIn tab gives up at 30 s
const TAB_FILE_ASK = { linkedin: "BENTO_LI_FILE", messenger: "BENTO_MSGR_FILE" };
const MESSAGES_FILE_WAIT_MS = 20000; // from pressing Google Messages' own Download button to having the file
const MESSAGES_FILE_HOLD_MS = 8000; // how long its tab waits for its files; the history walk gives a batch 10 s
const LOST_FILES_MAX = 100; // how many wait to be tried again, the newest
// After a 429 or an empty run (fetches attempted, nothing came back), pause the backfill this long
// so we never hammer Gmail under pushback. storage.session survives worker suspension.
const BODIES_BACKOFF_MS = 30 * 60 * 1000;
const DAY_MS = 86400000;
// The Slack web-API backfill runs on its own cadence; it reads inside the open Slack tab.
const SLACK_BACKFILL_MIN_INTERVAL_MS = 30 * 60 * 1000;
// Gmail's inbox is read with one request from an open Gmail tab (content.js -> gmail-sync.js). The
// full read (which may also take mail OUT of Bento's inbox) runs every 30 minutes; the add-only quick
// read runs on new mail, on a Bento Refresh and every 5 minutes, never more than once a minute, or once in
// 20 seconds for new mail: Scott sees that within a minute, and under 30 seconds Chrome doesn't stop the
// waiting worker (a2938).
const SWEEP_MIN_INTERVAL_MS = 30 * 60 * 1000;
const QUICK_SWEEP_MIN_INTERVAL_MS = 5 * 60 * 1000;
const QUICK_SWEEP_DEBOUNCE_MS = 4000;
const QUICK_SWEEP_FLOOR_MS = 60 * 1000;
const NEW_MAIL_FLOOR_MS = 20 * 1000;
// Rows per /api/ingest post when handing Bento an inbox read.
const INGEST_CHUNK = 200;

let syncingInbox = false;
// A full read asked for while one was running: run it when that one finishes, never drop it. The same for a quick
// read for new mail, which the one running may have been too early to see (a2938).
let pendingFullSweep = false;
let pendingQuickSweep = false;
// New mail a Gmail tab was told of that no read has shown yet, as Gmail's search can lag behind (a2938): message id ->
// how many more reads to look for it in.
const awaitedMail = new Map();
const AWAITED_READS = 3;

// The lookback cutoff (epoch ms) from the server's sync_window_days, or 0 for "all mail".
async function sweepCutoffMs() {
  try {
    const res = await fetch(BENTO_URL + SETTINGS_PATH);
    if (!res.ok) return 0;
    const settings = await res.json();
    const days = settings && settings.sync_window_days;
    return typeof days === "number" && days > 0 ? Date.now() - days * DAY_MS : 0;
  } catch (err) {
    console.warn("Bento: could not read sync window, sweeping all mail", err);
    return 0;
  }
}

// The content script posts BENTO_INBOX_TRUTH after paging Gmail's own #search/in:inbox results
// to the window edge and confirming the search box showed in:inbox. That set is the whole inbox
// across every category: relay it so the server sets exactly those rows in and everything else out.
// complete:false (truncated/unconfirmed) is forwarded too -- the server rejects it rather than
// half-applying, so a partial read can never rewrite the truth DB.
chrome.runtime.onMessage.addListener(function (message) {
  if (!message || message.type !== "BENTO_INBOX_TRUTH") return;
  const account = message.account;
  const ids = Array.isArray(message.ids) ? message.ids : [];
  if (!account) return;
  bentoFetch(INBOX_TRUTH_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // removals MUST be forwarded: the quick add-only pass sends removals:false, and dropping it made
    // the server treat every quick pass as a full one, demand completeness, and reject it.
    body: JSON.stringify(Object.assign({
      account: account,
      // source lets the server key the truth to the right id namespace (gmail:/slack:); defaults to
      // gmail so the Gmail sweep's existing posts are unchanged.
      source: message.source || "gmail",
      ids: ids,
      complete: message.complete === true,
      removals: message.removals !== false,
      // The Messages removal pass carries the oldest drawn conversation's time (epoch seconds) as the
      // floor below which rows may be virtualised off-screen and must not be swept; the Slack history
      // search carries how far back it looked. Forwarded as-is; the server ignores it for Gmail.
      floor: typeof message.floor === "number" ? message.floor : null,
      // A complete Messenger list walk's authoritative conversation-id set (a2795 A01): the server drops any
      // Messenger inbox thread absent from it. Forwarded only when present; the server guards the sweep itself.
      authoritative_threads: Array.isArray(message.authoritative_threads) ? message.authoritative_threads : undefined,
      // A Messenger /requests/ walk's {cid: 'request'|'spam'} map (a2795 M22): the server sets each class and,
      // on a complete both-tab walk, clears the flag on any thread no longer in Requests. Forwarded when present.
      request_classes:
        message.request_classes && typeof message.request_classes === "object" ? message.request_classes : undefined,
      // Where LinkedIn now keeps the conversations that moved: {id: 'inbox'|'away'}. Forwarded when present.
      places: message.places && typeof message.places === "object" ? message.places : undefined,
      // view is new for inbox-truth (a2985): "inbox" when the read was of the site's real inbox/chat list,
      // otherwise what it really was ("search"/"archived"/"requests"/"history"). The content script sets it
      // from the page state at the read; forwarded as-is, dropped (undefined) when it sent none.
      view: typeof message.view === "string" ? message.view : undefined
    }, causalStamps(message.observed_at)))
  }).catch(function (err) {
    console.warn("Bento: inbox-truth relay failed", err);
  });
});

// The Slack content script posts BENTO_SLACK_UNREAD: the sidebar's per-conversation read state
// ({rows:[{cid,unread}], complete}). Relay to the server, which lights or clears the unread dot on each
// listed Slack conversation. complete=false (sidebar not found) is forwarded so the server can skip it
// rather than clearing every dot on a missed scrape.
chrome.runtime.onMessage.addListener(function (message) {
  if (!message || message.type !== "BENTO_SLACK_UNREAD") return;
  const rows = Array.isArray(message.rows) ? message.rows : [];
  bentoFetch(SLACK_UNREAD_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(Object.assign({ rows: rows, complete: message.complete === true },
      causalStamps(message.observed_at)))
  }).catch(function (err) {
    console.warn("Bento: slack-unread relay failed", err);
  });
});

// The Slack backfill posts BENTO_EMAIL_AVATARS: {email, image_url} pairs harvested from users.info
// (people Scott has talked to on Slack). Relay to the server, which caches each and stamps the photo
// onto that sender's Gmail messages. This is the fallback for sender photos -- users.lookupByEmail is
// refused for our token type -- and sends no address to Slack (the emails came FROM Slack profiles).
chrome.runtime.onMessage.addListener(function (message) {
  if (!message || message.type !== "BENTO_EMAIL_AVATARS") return;
  const results = Array.isArray(message.results) ? message.results : [];
  if (!results.length) return;
  bentoFetch(EMAIL_AVATARS_REPORT_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ results: results })
  }).catch(function (err) {
    console.warn("Bento: email-avatars relay failed", err);
  });
});

// --- Gmail through the tabs Scott already has open ---------------------------------------------
//
// Every Gmail read and change goes through a Gmail tab that is already open, as small requests to
// Gmail's own sync service (content.js -> gmail-sync.js). Nothing here opens, reloads or focuses a
// tab: the hidden sweep and drain tabs this replaced got the account locked for unusual activity.
// An account with no open Gmail tab simply waits until one is open. (Only when Chrome has put every
// Gmail tab to sleep is one of them loaded again, see tendTabs.)

// --- Account cache and URL-keyed tab matching -------------------------------------------------
//
// The worker keeps the approved accounts from /api/accounts so it can tie a tab to an account by the page URL
// that account syncs from, without a fetch on every drain. Refreshed on the 5-minute alarm and whenever a
// content script asks BENTO_ACCOUNT_STATE.
let bentoAccounts = [];

// The approved accounts the worker last read (each with its address, enabled flag, driver and learned url).
function cachedAccounts() { return bentoAccounts; }

// Re-read the approved accounts; true when it updated, false when Bento couldn't be reached (so a caller can
// still tell "off" from "can't say").
async function refreshAccountsCache() {
  try {
    const res = await bentoFetch("/api/accounts");
    const listed = await res.json();
    // A malformed body is "can't say", not "no accounts": keep the prior cache and report failure, the same as an
    // unreachable Bento, so a caller never reads a reachable-but-garbled reply as every account having gone away.
    if (!listed || !Array.isArray(listed.accounts)) return false;
    bentoAccounts = listed.accounts;
    return true;
  } catch (err) {
    console.warn("Bento: could not read the accounts", err);
    return false;
  }
}

// url_keys where a tab is signed in as a DIFFERENT account than the one that syncs from that url (Gmail's /u/N
// can follow sign-in order). Such a tab is not used for the stored account; the health report reads this to say
// "signed in as another account at this URL". Rebuilt as tabsByAccount matches each driver.
let bentoOtherUrlKeys = new Set();
function signedInOther(urlKey) { return bentoOtherUrlKeys.has(urlKey); }

// Each of this driver's accounts mapped to the open tab to drive it through, as account -> tabId. A tab belongs
// to the account whose learned url equals the tab's accountUrlOf key; an account whose url is '' (not learned
// yet) falls back to the identity ping, whose reply names it. A tab at an account's url that pings as another
// account is left out and its url_key flagged (signedInOther). tabpick.js breaks a tie (a live session wins).
// A fixed-account driver (Messages/Messenger/LinkedIn) has one account at a constant url.
async function tabsByAccount(driver) {
  const found = await new Promise((resolve) => {
    chrome.tabs.query({ url: driver.match }, (tabs) => resolve(chrome.runtime.lastError ? [] : tabs || []));
  });
  const live = found.filter((tab) => !isAsleep(tab));
  if (driver.account === "fixed") {
    return new Map(live.length ? [[driver.fixedAccount, live[0].id]] : []);
  }
  const platform = driver.id;
  // Ask each live tab who it is and where it reduces to, once; count the ones that stay quiet for the log.
  const quiet = new Set(live);
  const replies = await Promise.all(live.map((tab) => new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ tab: tab, resp: null }), WHOAMI_TIMEOUT_MS);
    chrome.tabs.sendMessage(tab.id, { type: driver.ping }, (resp) => {
      clearTimeout(timer);
      if (!chrome.runtime.lastError && resp) quiet.delete(tab);
      resolve({ tab: tab, resp: chrome.runtime.lastError ? null : resp });
    });
  })));
  if (quiet.size) {
    workerDiag(platform + "-tabs", { tabs: live.length, tabsQuiet: quiet.size,
      quietFrozen: [...quiet].filter((tab) => tab.frozen).length });
  }
  const byAccount = new Map();
  // Group the replies by the account url each tab reduces to, in one pass, so the per-account matching below
  // is a map lookup rather than a full scan of every reply (O(accounts + tabs), not O(accounts * tabs)).
  const repliesByUrl = new Map();
  for (const reply of replies) {
    const key = driver.accountUrlOf(reply.tab.url || "");
    if (!repliesByUrl.has(key)) repliesByUrl.set(key, []);
    repliesByUrl.get(key).push(reply);
  }
  // The learned urls for this driver, and the accounts keyed by them: a url-keyed account is driven ONLY through
  // a tab at its own url, and a tab sitting at any learned url is url-keyed territory -- neither takes part in the
  // identity fallback below, or a tab at account A's url that pings as B would be handed to B (wrong-tab drains).
  const learnedUrls = new Set();
  const urlKeyedAccounts = new Set();
  for (const acc of cachedAccounts()) {
    if (acc.driver === platform && acc.url) { learnedUrls.add(acc.url); urlKeyedAccounts.add(acc.address); }
  }
  // Accounts with a learned url: matched by url, then identity-checked so a wrong account at that url is caught.
  for (const acc of cachedAccounts()) {
    if (acc.driver !== platform || !acc.url) continue;
    const here = repliesByUrl.get(acc.url) || [];
    const picker = bentoTabPicker();
    let mismatch = false;
    for (const { tab, resp } of here) {
      if (!resp || !resp.account) continue;
      if (resp.account === acc.address) picker.offer(resp, tab.id);
      else mismatch = true;
    }
    const chosen = picker.byAccount.get(acc.address);
    if (chosen !== undefined) byAccount.set(acc.address, chosen);
    // Flag the url whenever ANY tab there answers as another account, independent of whether a matching tab was
    // also found -- two tabs at one url (one right, one wrong) must still surface the wrong one to the health row.
    if (mismatch) bentoOtherUrlKeys.add(acc.url);
    else bentoOtherUrlKeys.delete(acc.url);
  }
  // Everything else -- an account whose url isn't learned, or isn't in the cache -- by identity, as before.
  // Skip tabs that sit at a learned url (those belong to a url-keyed account) and accounts that have a learned
  // url (they resolve only through their own url), so identity never routes a url-keyed account to a foreign tab.
  const fallback = bentoTabPicker();
  for (const { tab, resp } of replies) {
    if (!resp || !resp.account) continue;
    if (learnedUrls.has(driver.accountUrlOf(tab.url || ""))) continue;
    if (urlKeyedAccounts.has(resp.account)) continue;
    if (!byAccount.has(resp.account)) fallback.offer(resp, tab.id);
  }
  for (const [account, tabId] of fallback.byAccount) {
    if (!byAccount.has(account)) byAccount.set(account, tabId);
  }
  return byAccount;
}

// The one Messages account (matches messages-content.js MESSAGES_ACCOUNT and the server's account id).
const MESSAGES_ACCOUNT = "messages";
// The one Messenger account (matches messenger-content.js MESSENGER_ACCOUNT and the server's account
// id). Read-only: it is never drained to a tab, so it only ever names the account for the filter below.
const MESSENGER_ACCOUNT = "messenger";
// The one LinkedIn account (matches linkedin-content.js LINKEDIN_ACCOUNT and the server's account id).
const LINKEDIN_ACCOUNT = "linkedin";

// Whether an account id belongs to the address driver (Gmail): the driver table owns the gmail-vs-rest split
// now, so the drains ask it instead of testing the id for an "@".
function isAddressAccount(account) {
  const id = bentoDriverIdForAccount(account);
  return !!id && BENTO_DRIVERS[id].account === "address";
}

// What ``start(done)`` hands to done, or ``otherwise`` when it hasn't within ``ms``: a stuck tab never holds the queue.
function within(ms, otherwise, start) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(otherwise), ms);
    start((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

// Whether a tab holds a CURRENT Bento script that may be driven: "yes", "elsewhere" when it answers but Google has
// switched its single Messages web session to another tab (``active``: false -- driving this one presses dead
// controls Google never sees, a2981), "absent" when nothing there is listening (a tab left over from before an
// extension reload), or "silent" when the tab didn't answer in time.
function pingTab(tab, ms) {
  return within(ms, "silent", (done) => {
    chrome.tabs.sendMessage(tab.id, { type: "BENTO_PING" }, (resp) => {
      if (chrome.runtime.lastError || !resp || resp.ok !== true) { done("absent"); return; }
      if (typeof resp.unsent === "boolean") messagesUnsent.set(tab.id, resp.unsent); // its check-in flag (a2981)
      done(resp.active === false ? "elsewhere" : "yes");
    });
  });
}

// Google Messages tab id -> whether, when last heard from, it held an unsent text of Scott's. A discarded tab's
// page is gone and can no longer be asked, so the content script reports this at check-in (its ping) and pushes it
// when the tab is hidden and on pagehide (a2981); findMessagesTab consults it so reviving a sleeping tab -- which
// reloads it -- never throws away a draft he left half-typed.
const messagesUnsent = new Map();
chrome.runtime.onMessage.addListener(function (message, sender) {
  if (message && message.type === "BENTO_MESSAGES_UNSENT" && sender && sender.tab) {
    messagesUnsent.set(sender.tab.id, message.unsent === true);
  }
});

// Runs INSIDE the tab, next to Bento's scripts: how far they got, as 0/1 facts for the diagnostic below.
function messagesScriptState() {
  const bento = window.Bento;
  return {
    connected: chrome.runtime && chrome.runtime.id ? 1 : 0,
    commonLoaded: bento ? 1 : 0,
    commonAlive: bento && bento.alive && bento.alive() ? 1 : 0,
    started: bento && window.__bentoMessagesStarted === bento ? 1 : 0,
    hidden: document.hidden ? 1 : 0,
  };
}

// Put the manifest's Messages scripts into an open tab in place, and ask whether they came up. Never a reload:
// that can evict Scott's phone pairing (#46). A script already live there ignores it, and an orphaned one shuts
// itself down. Resolves like pingTab, or "refused" when Chrome won't let Bento into the tab.
async function injectMessagesTab(tab) {
  const entry = chrome.runtime.getManifest().content_scripts.find((cs) => cs.matches.includes(MESSAGES_MATCH) && cs.world !== "MAIN");
  const target = { tabId: tab.id };
  let put, answer;
  let tries = 0;
  // Chrome sometimes never finishes an injection asked for just after the extension reloaded, so ask again.
  do {
    tries++;
    put = await within(INJECT_TIMEOUT_MS, "silent", (done) => {
      chrome.scripting.executeScript({ target, files: entry.js, injectImmediately: true },
        () => done(chrome.runtime.lastError ? "refused" : "yes"));
    });
    answer = put === "yes" ? await pingTab(tab, INJECT_TIMEOUT_MS) : put;
    // "elsewhere" (Google switched its session to another tab) is terminal: re-injecting a switched-off tab only
    // answers "elsewhere" again, so stop rather than burn every try (a2981).
  } while (answer !== "yes" && answer !== "refused" && answer !== "elsewhere" && tries < INJECT_TRIES);
  const state = answer === "yes" ? {} : await within(PING_TIMEOUT_MS, {}, (done) => {
    chrome.scripting.executeScript({ target, func: messagesScriptState, injectImmediately: true }, (frames) => {
      done(chrome.runtime.lastError || !frames || !frames[0] ? {} : frames[0].result);
    });
  });
  workerDiag("messages-reinject", Object.assign({
    failed: put === "yes" ? 0 : 1, answering: answer === "yes" ? 1 : 0, absent: answer === "absent" ? 1 : 0,
    silent: answer === "silent" ? 1 : 0, refused: answer === "refused" ? 1 : 0, tries: tries,
    workerAgeMs: Date.now() - WORKER_STARTED,
  }, state));
  return answer;
}

const MESSAGES_TAB_TROUBLE = {
  closed: "isn't open in Chrome",
  asleep: "is asleep in Chrome; click its tab once",
  absent: "is open, but Bento couldn't start in its tab; try again in a minute",
  silent: "is open, but its tab isn't responding; click it once and try again",
  refused: "is open, but Chrome won't let Bento into its tab; check the extension's site access",
  elsewhere: "is open in another tab",
};

// Reload a discarded tab in place (never in front) and wait until it has a page again -- status "complete" --
// or a timeout, so the caller can ping the fresh page rather than the empty shell. Keeps it from being discarded
// again afterwards. For Google Messages this is the safe side of #46: a discarded tab's page is already gone, so
// the pairing went with it; reloading can only restore it, where the old "asleep" dead-ended until Scott clicked
// (a2976). Resolves once, whether the reload finished, failed or timed out.
function wakeDiscardedTab(tabId) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, TAB_WAKE_TIMEOUT_MS);
    function onUpdated(id, info) {
      if (id === tabId && info && info.status === "complete") finish();
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.reload(tabId, () => {
      if (chrome.runtime.lastError) { finish(); return; }
      chrome.tabs.update(tabId, { autoDiscardable: false }, () => { void chrome.runtime.lastError; });
    });
  });
}

// The open, LIVE Google Messages tab, as {id}, or {why} there is none (a MESSAGES_TAB_TROUBLE key). When none
// answers, the scripts are put back and each is asked again, for longer. Google keeps ONE web session: a tab it
// switched off answers but its controls are dead (a2981), so a tab that pings "elsewhere" is skipped, and when
// EVERY answering tab is switched off the reason is "elsewhere" ("is open in another tab"), not a false "asleep".
// A caller that needs the tab to act (``wake``) reloads a discarded one in place and retries ONCE before giving up
// with "asleep" (a2976); the startup check leaves ``wake`` off -- it only re-injects, never reloads (#46). Never
// opens a tab (#46). ``reloaded`` guards the retry so a tab that will not come back is reported, not looped.
async function findMessagesTab({ wake = false, reloaded = false } = {}) {
  const tabs = await new Promise((resolve) => {
    chrome.tabs.query({ url: MESSAGES_MATCH }, (found) => resolve(chrome.runtime.lastError ? [] : found || []));
  });
  const awake = tabs.filter((tab) => !tab.discarded);
  // Every open tab is discarded and a caller needs one: wake it and try again, just once, before reporting asleep.
  // Reviving a discarded tab reloads it, and reloading throws away any unsent text Scott left typed there -- which
  // the tab, discarded, can no longer be asked about, so its LAST-KNOWN flag decides (a2981). Reload only a tab
  // whose flag is not "held a draft"; when every sleeping tab did, report "asleep" (he clicks it, and his words
  // are safe) rather than reload one out from under him.
  if (wake && !awake.length && tabs.length && !reloaded) {
    const sparable = tabs.find((tab) => messagesUnsent.get(tab.id) !== true);
    if (!sparable) return { why: "asleep" };
    await wakeDiscardedTab(sparable.id);
    return findMessagesTab({ wake: true, reloaded: true });
  }
  let elsewhere = false; // some tab answered, but Google has switched its live session to another tab
  for (const tab of awake) {
    const ping = await pingTab(tab, PING_TIMEOUT_MS);
    if (ping === "yes") return { id: tab.id };
    if (ping === "elsewhere") elsewhere = true;
  }
  let why = tabs.length ? "asleep" : "closed";
  for (const tab of awake) {
    const put = await injectMessagesTab(tab);
    if (put === "yes") return { id: tab.id };
    if (put === "elsewhere") elsewhere = true;
    else why = put;
  }
  if (elsewhere) why = "elsewhere"; // a switched-off tab that answers outranks a vague "asleep"
  if (tabs.length) workerDiag("messages-tab", { open: tabs.length, awake: awake.length, answering: 0, reloaded: reloaded ? 1 : 0, elsewhere: elsewhere ? 1 : 0 });
  return { why: why };
}

// Read one account's inbox (BENTO_READ_INBOX) or sent mail (BENTO_READ_SENT) in its open tab:
// {ok, error, rows, ids, complete}.
function readListInTab(tabId, type, cutoffMs, lookup) {
  return new Promise((resolve) => {
    // A tab that reloads or hangs mid-read must not hold the read forever.
    setTimeout(() => resolve({ ok: false, error: "read timed out" }), INBOX_READ_TIMEOUT_MS);
    chrome.tabs.sendMessage(tabId, Object.assign({ type: type, cutoffMs: cutoffMs }, lookup), (resp) => {
      if (chrome.runtime.lastError || !resp) {
        resolve({ ok: false, error: "no response from tab" });
        return;
      }
      resolve(resp);
    });
  });
}

// Hand Bento one inbox read: the rows first (so every id exists), then the inbox truth. A quick read
// only adds to the inbox; a full, complete read also takes out what Gmail no longer has there.
async function postInbox(account, read, full) {
  // Every post of this one inbox read -- rows, truth, each category -- carries that read's start (a2985).
  const observedAt = read.observed_at;
  await postRows(account, read.rows, full, undefined, undefined, undefined, undefined, observedAt);
  // A full, complete read still posts its truth when empty so the server clears an inbox Gmail
  // emptied; a quick read with nothing new has no truth to add.
  if (!read.ids.length && !full) return;
  await bentoFetch(INBOX_TRUTH_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // view "inbox": the in:inbox search read is the real inbox (a2985).
    body: JSON.stringify(Object.assign({ account: account, source: "gmail", ids: read.ids,
      complete: full && read.complete === true, removals: full, view: "inbox" }, causalStamps(observedAt)))
  });
  // A full, complete, non-empty inbox read is authoritative across every category: set each
  // non-primary category's membership from it so new promotional mail lands under Promotions (and
  // leaves Primary), and mail Gmail moved between tabs follows. An empty per-category set is posted
  // too, so a category Gmail emptied is cleared; but the whole read being empty is skipped (same
  // guard as inbox-truth -- a failed scrape must never clear the tabs). The server rejects an
  // incomplete sweep, so this only fires when the read paged the whole window.
  if (full && read.complete === true && read.ids.length) {
    const categories = read.categories && typeof read.categories === "object" ? read.categories : {};
    // The four categories are independent, so set them concurrently rather than one round trip each.
    await Promise.all(INBOX_CATEGORIES.map((token) => {
      const ids = Array.isArray(categories[token]) ? categories[token] : [];
      return bentoFetch(CATEGORY_TRUTH_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.assign({ account: account, source: "gmail", category: token,
          ids: ids, complete: true }, causalStamps(observedAt)))
      });
    }));
  }
}

// Hand Bento Gmail's OWN Inbox-folder listing (the fd request the Inbox page makes), read off the label
// index. Gmail's search index can lag that view, so the in:inbox sweep above sometimes omits a thread the
// Inbox still shows (a2862); this ADDS those back. Add-only: ``folder_view`` tells the server this is the
// folder read, which it forces to add-only until a live QA pass proves the capture complete -- removals
// stay on the confirmed search path. Rows first so every id exists; the folder read is not label truth.
async function postInboxFolder(account, read) {
  if (!read.ids.length) return;
  // The folder read's start is when Gmail's own page fetched the fd listing (captured passively, so often
  // older than now) -- the reply carries that capture time as observed_at. view "inbox": the Inbox-folder
  // read is the real inbox (a2985).
  const observedAt = read.observed_at;
  await postRows(account, read.rows, false, undefined, undefined, undefined, undefined, observedAt);
  await bentoFetch(INBOX_TRUTH_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(Object.assign({ account: account, source: "gmail", ids: read.ids,
      complete: read.complete === true, removals: false, folder_view: true, view: "inbox" },
      causalStamps(observedAt)))
  });
}

// Hand Bento rows from a read, in chunks. ``labelTruth``: a full inbox read's rows carry Gmail's labels as
// the truth Bento maps into its own labels; a sent read's rows only add messages. ``drafts`` marks a batch
// as draft mail so the server files it in Drafts rather than Sent. ``source``/``view`` default to a Gmail
// inbox read, so every existing caller is unchanged; a search read passes its own source and view "search".
async function postRows(account, rows, labelTruth, drafts, source, view, searchQuery, observedAt) {
  for (let i = 0; i < rows.length; i += INGEST_CHUNK) {
    await bentoFetch(INGEST_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // observedAt is the Gmail read's start (its reply carries it); every chunk of the one read shares it,
      // and sent_at is stamped per POST (a2985).
      body: JSON.stringify(Object.assign({ account: account, account_name: "", source: source || "gmail",
        messages: rows.slice(i, i + INGEST_CHUNK), labels: [], view: view || "", gmail_label_truth: labelTruth,
        drafts: drafts === true, search_query: searchQuery || "" }, causalStamps(observedAt)))
    });
  }
}

// Tell Bento which of Spam, Trash and Sent Gmail has each message in, and which are snooze reminders rather
// than mail, off the labels every read of this sweep carried. Then look up the few it is unsure of, and the
// ones that look like a draft Gmail no longer has, and tell it those too. If Bento refuses the first, it stops.
async function postFolders(account, tabId, reads) {
  // This post merges several reads, so observed_at is the OLDEST of the reads it is built from (a2985): the
  // whole set is only as fresh as its stalest member.
  const post = async (fields, observedAt) => {
    const res = await bentoFetchNoted(GMAIL_FOLDERS_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.assign({ account: account }, fields, causalStamps(observedAt)))
    });
    return res.ok ? res.json() : null;
  };
  const good = reads.filter((r) => r.ok);
  const first = await post({ folders: Object.assign({}, ...good.map((r) => r.folders || {})),
    reminders: good.flatMap((r) => r.reminders || []) }, oldestObserved(good.map((r) => r.observed_at)));
  if (!first) return;
  const check = Array.isArray(first.check) ? first.check : [];
  const suspects = Array.isArray(first.reminders) ? first.reminders : [];
  const looked = check.length || suspects.length
    ? await readListInTab(tabId, "BENTO_READ_MESSAGES", 0, { ids: check, reminders: suspects }) : {};
  const ghosts = Array.isArray(first.ghosts) ? first.ghosts : [];
  const sought = ghosts.length ? await readListInTab(tabId, "BENTO_FIND_GONE", 0, { suspects: ghosts }) : {};
  const second = looked.folders || sought.gone ? await post({ folders: looked.folders || {},
    reminders: looked.reminders || [], gone: sought.gone || [], here: sought.here || [] },
    oldestObserved([looked.observed_at, sought.observed_at])) : null;
  workerDiag("gmail-folders", { account: account, changed: (first.changed || 0) + ((second && second.changed) || 0),
    checked: Object.keys(looked.folders || {}).length, sought: ghosts.length, gone: (sought.gone || []).length });
}

// Fire-and-forget a version-tagged POST whose failure must never derail the caller (diags, health):
// the refusal is logged by path, nothing is retried, nothing throws.
function bentoPostBestEffort(path, body) {
  return bentoFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  }).catch((err) => console.warn("Bento: " + path.split("?")[0] + " post failed", err));
}

function workerDiag(type, fields) {
  bentoPostBestEffort(DIAG_PATH, Object.assign({ type: type }, fields));
}

// Read every open account's inbox once. ``full`` also lets Bento take mail out of its inbox.
async function syncInboxes(full) {
  if (syncingInbox) {
    workerDiag("gmail-inbox", { step: "busy", full: full });
    if (full) pendingFullSweep = true;
    else pendingQuickSweep = true;
    return;
  }
  syncingInbox = true;
  try {
    const now = Date.now();
    await chrome.storage.session.set(full ? { bentoLastSweep: now, bentoLastQuickSweep: now }
      : { bentoLastQuickSweep: now });
    const cutoffMs = await sweepCutoffMs();
    const tabs = await tabsByAccount(BENTO_DRIVERS.gmail);
    for (const [account, tabId] of tabs) {
      const read = await readListInTab(tabId, "BENTO_READ_INBOX", cutoffMs);
      const inboxDiag = { account: account, full: full, ok: read.ok === true, error: read.error || "",
        messages: Array.isArray(read.ids) ? read.ids.length : 0, complete: read.complete === true };
      // Content-free confirmation of which internal label ids mark the categories on the live tab:
      // flatten the tally to scalar "cat_<labelid>" keys, because /api/diag collapses a nested object
      // to just a length (so a nested shapes object would be invisible). Label ids only, no content.
      Object.keys(read.categoryShapes || {}).forEach((label) => {
        inboxDiag["cat_" + label] = read.categoryShapes[label];
      });
      workerDiag("gmail-inbox", inboxDiag);
      if (read.ok && full) await learnLabelIds(account, tabId);
      if (read.ok) await postInbox(account, read, full);
      if (read.ok) read.ids.forEach((id) => awaitedMail.delete(id));
      // Also read Gmail's OWN Inbox-folder listing and ADD any thread the in:inbox search omitted (its
      // index can lag the label view, a2862). Every sweep, add-only -- so it is safe without the full
      // pass; it is a no-op when no inbox folder load has been captured in this tab yet.
      if (read.ok) {
        const folder = await readListInTab(tabId, "BENTO_READ_INBOX_FOLDER", cutoffMs);
        workerDiag("gmail-inbox-folder", { account: account, ok: folder.ok === true, error: folder.error || "",
          messages: Array.isArray(folder.ids) ? folder.ids.length : 0, complete: folder.complete === true });
        if (folder.ok) await postInboxFolder(account, folder);
      }
      if (read.ok && full) {
        // Sent mail outside inbox threads, so Bento's Sent folder has it (one more list request).
        const sent = await readListInTab(tabId, "BENTO_READ_SENT", cutoffMs);
        workerDiag("gmail-sent", { account: account, ok: sent.ok === true, error: sent.error || "",
          messages: Array.isArray(sent.rows) ? sent.rows.length : 0 });
        if (sent.ok) await postRows(account, sent.rows, false, undefined, undefined, undefined, undefined, sent.observed_at);
        // Draft mail, mirrored read-only into Bento's Drafts folder (one more list request). The diag
        // is content-free: the parser's id-shape tally is FLATTENED into top-level integer keys
        // ("shape_<prefix>") so the server's /api/diag logger prints the prefixes -- it reduces a
        // nested object to just a length, so a nested shapes object would be invisible.
        const drafts = await readListInTab(tabId, "BENTO_READ_DRAFTS", cutoffMs);
        const draftDiag = { account: account, ok: drafts.ok === true, error: drafts.error || "",
          messages: Array.isArray(drafts.rows) ? drafts.rows.length : 0, complete: drafts.complete === true };
        Object.keys(drafts.shapes || {}).forEach((prefix) => {
          draftDiag["shape_" + prefix] = drafts.shapes[prefix];
        });
        workerDiag("gmail-drafts", draftDiag);
        if (drafts.ok) {
          // drafts=true tells the server this batch is drafts, so it files them in Drafts not Sent.
          await postRows(account, drafts.rows, false, true, undefined, undefined, undefined, drafts.observed_at);
          // Drafts truth: a complete read is the whole Drafts folder, so the server sets exactly
          // these in and drops what Gmail no longer has (mirrors postInbox's inbox-truth POST).
          await bentoFetch(DRAFTS_TRUTH_PATH, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(Object.assign({ account: account, source: "gmail", ids: drafts.ids,
              complete: drafts.complete === true }, causalStamps(drafts.observed_at)))
          });
        }
        await postFolders(account, tabId, [read, sent, drafts,
          await readListInTab(tabId, "BENTO_READ_SPAM", cutoffMs),
          await readListInTab(tabId, "BENTO_READ_TRASH", cutoffMs)]);
      }
    }
    // A full sweep also refreshes Slack. syncInboxes only walks Gmail tabs, and the Slack DOM scrape
    // sees just the open conversation, so the read-only web-API backfill (slack-api.js) is what keeps
    // DMs, mentions and threads current. Without this, a user "Resync" (BENTO_TRIGGER_SWEEP ->
    // syncInboxes(true)) never reached Slack -- it refreshed only on the independent 30-min alarm.
    // Honours slack-api.js's own note: "The worker pokes the backfill ... at the end of the full sweep".
    if (full) await runSlackBackfill();
  } catch (err) {
    // Report it where Scott's sync problems are read (the server's diag log); the next read retries.
    workerDiag("gmail-inbox", { full: full, ok: false, error: String(err) });
  } finally {
    syncingInbox = false;
    const quick = pendingQuickSweep;
    pendingQuickSweep = false;
    if (pendingFullSweep) {
      pendingFullSweep = false;
      syncInboxes(true);
    } else if (mailStillAwaited() || quick) {
      requestQuickSweep(NEW_MAIL_FLOOR_MS);
    }
  }
}

// Whether new mail is still to be looked for, now that one more read is over.
function mailStillAwaited() {
  awaitedMail.forEach((left, id) => {
    if (left > 1) awaitedMail.set(id, left - 1);
    else awaitedMail.delete(id);
  });
  return awaitedMail.size > 0;
}

// The label ids a tab reported that Bento does not hold yet, or holds wrongly: what is worth posting.
function newLabelIds(ids, known) {
  const fresh = {};
  Object.keys(ids).forEach((path) => { if (ids[path] !== known[path]) fresh[path] = ids[path]; });
  return fresh;
}

// Learn Gmail's ids for this account's labels, so labels set in Gmail can map into Bento. The tab hands
// over the whole catalog Gmail sent it, which costs Gmail nothing. The labels the server asks about (at
// most five, least recently tried first) that are not in it cost one search each; never all labels at
// once, because a burst of requests is what got the account locked.
async function learnLabelIds(account, tabId) {
  const res = await bentoFetch(GMAIL_LABELS_TO_LEARN_PATH + "?account=" + encodeURIComponent(account));
  if (!res.ok) return;
  const toLearn = await res.json();
  const paths = Array.isArray(toLearn.paths) ? toLearn.paths.slice(0, 5) : [];
  const known = toLearn.known || {};
  const resp = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve({}), LABEL_LEARN_TIMEOUT_MS);
    chrome.tabs.sendMessage(tabId, { type: "BENTO_RESOLVE_LABELS", paths: paths, known: known }, (r) => {
      clearTimeout(timer);
      resolve(!chrome.runtime.lastError && r ? r : {});
    });
  });
  const ids = resp.ids || {};
  const learned = newLabelIds(ids, known);
  workerDiag("gmail-labels", { account: account, asked: paths.length,
    learned: paths.filter((path) => ids[path]).length });
  const posted = Object.keys(learned).length;
  let accepted = 0;
  if (posted) {
    const res = await bentoFetch(GMAIL_LABEL_IDS_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account: account, label_ids: learned })
    });
    if (res.ok) accepted = (await res.json()).recorded || 0;
  }
  // Content-free observer trace (a2821): the page script's scan counts plus what this cycle posted and
  // the server accepted (rows whose Gmail id it actually cached). Counts only; no name, id or body.
  const obs = resp.observer || {};
  workerDiag("gmail-labels-observer", {
    account: account,
    responses: obs.responses || 0, bytes: obs.bytes || 0,
    xIds: obs.xIds || 0, extracted: obs.pairs || 0, posted: posted, accepted: accepted
  });
}

// Poke the Slack web-API backfill on its own ~30-min cadence, NOT gated by the Gmail sweep's
// ``sweeping`` flag: a stuck Gmail full pass left ``sweeping`` true and silently blocked the backfill,
// stranding the Slack inbox. The backfill runs read-only in the Slack tab and posts its own inbox
// truth; this just rate-limits how often we poke it. Every alarm also asks for the light, add-only read, so a
// new message is in Bento within five minutes however long the full one takes.
async function maybeSlackBackfillOnAlarm() {
  readSlackLightly("");
  const { bentoLastSlackBackfill = 0 } =
    await chrome.storage.session.get("bentoLastSlackBackfill");
  if (Date.now() - bentoLastSlackBackfill < SLACK_BACKFILL_MIN_INTERVAL_MS) return;
  // One that no tab took is asked for again at the next alarm, not in half an hour.
  if (await runSlackBackfill()) await chrome.storage.session.set({ bentoLastSlackBackfill: Date.now() });
}

// New mail and Bento Refresh ask for a quick read. It waits a moment, so a burst coalesces into one, and until
// ``floorMs`` after the last read. One already waiting is brought forward, never put off.
let quickSweep = null; // {timer, due}
async function requestQuickSweep(floorMs) {
  const { bentoLastQuickSweep = 0 } = await chrome.storage.session.get("bentoLastQuickSweep");
  const now = Date.now();
  const due = Math.max(now + QUICK_SWEEP_DEBOUNCE_MS, bentoLastQuickSweep + floorMs);
  if (quickSweep && quickSweep.due <= due) return;
  if (quickSweep) clearTimeout(quickSweep.timer);
  quickSweep = { due: due, timer: setTimeout(() => {
    quickSweep = null;
    syncInboxes(false);
  }, due - now) };
}

// A Gmail tab's page was told of new inbox mail.
chrome.runtime.onMessage.addListener(function (message) {
  if (!message || message.type !== "BENTO_NEW_MAIL" || !Array.isArray(message.ids)) return;
  message.ids.forEach((id) => awaitedMail.set(id, AWAITED_READS));
  requestQuickSweep(NEW_MAIL_FLOOR_MS);
});

// --- Action mirroring ------------------------------------------------------------------

// Work that never runs twice at once -> whether it was asked for again while running.
const underWay = new Map();

// Run ``work``, or if it is running already, once more when it ends: what was queued in the meantime may have
// come too late for this run, and would otherwise wait for the next alarm. It is marked as running before
// anything is awaited, since every open tab relays the same Refresh within a moment.
async function oneAtATime(work) {
  if (underWay.has(work)) {
    underWay.set(work, true);
    return;
  }
  try {
    do {
      underWay.set(work, false);
      await work();
    } while (underWay.get(work));
  } finally {
    underWay.delete(work);
  }
}

// Stamp each result with the `turn` of the handed-out item it reports (matched by id), so the server
// can tell a late report of an old try from the current one. The turn comes from the very item handed
// out for THIS try -- never a global id->turn map -- so an old try still reports its OLD turn after the
// same id has been handed out again. An item with no integer turn (an older server) is left without the key.
function stampTurns(results, items) {
  const turns = new Map();
  (items || []).forEach((it) => { if (it && Number.isInteger(it.turn)) turns.set(it.id, it.turn); });
  return (results || []).map((r) => (turns.has(r.id) ? Object.assign({}, r, { turn: turns.get(r.id) }) : r));
}

// A JSON POST whose failure is nothing to recover from: the next drain re-reports after the server's reclaim
// window. Swallows the error so a dropped report never throws into a drain.
async function postBestEffort(path, body) {
  try {
    await bentoFetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  } catch (err) {
    void err;
  }
}

// POST per-action outcomes to the server. Best-effort (see postBestEffort): a dropped report leaves the
// actions 'sent' and the next drain re-reports them. Shared by the row-menu apply path, the Messenger react
// path and the sends (their own ``path``; one never reported fails on the server in time, and says so).
async function reportActionResults(results, path) {
  return postBestEffort(path || ACTIONS_REPORT_PATH, { results: results });
}

// Gmail's reports go one after another, so a hold can never overtake the word that the change worked.
let gmailReports = Promise.resolve();
function reportGmailResults(results) {
  if (results.length) gmailReports = gmailReports.then(() => reportActionResults(results));
  return gmailReports;
}

// Apply the queued actions for one account inside its open tab, then report the per-action outcome to the
// server. The Messages mirror (``oneByOne``) applies and reports ONE action at a time: each probe can take a few
// seconds (scrolling to an off-screen conversation, opening a menu), so a slow action only times out itself.
// Gmail gets the whole batch, to change a conversation's label and place together, and reports as it goes.
async function applyForAccount(tabId, address, oneByOne = false) {
  let actions = [];
  try {
    const res = await bentoFetch(
      ACTIONS_PENDING_PATH + "?account=" + encodeURIComponent(address)
    );
    if (!res.ok) return;
    const payload = await res.json();
    actions = Array.isArray(payload.actions) ? payload.actions : [];
  } catch (err) {
    return;
  }
  if (!actions.length) return;
  // A react is a message-level write with its own content-script handler, so each goes out on
  // BENTO_GMAIL_REACT / BENTO_REACT_MESSAGES and is reported on its own; the rest ride BENTO_APPLY_ACTIONS.
  const reacts = actions.filter((a) => a.action === "react");
  const rest = actions.filter((a) => a.action !== "react");
  for (const react of reacts) await reportActionResults(stampTurns(await sendReact(tabId, react), [react]));
  if (!rest.length) return;
  if (!oneByOne) {
    await applyInGmail(tabId, rest);
    return;
  }
  for (const action of rest) await reportActionResults(stampTurns(await sendApply(tabId, [action], MESSAGES_ACTION_MS), [action]));
}

// The conversation id out of a Messenger thread_id ("messenger:<cid>" -> "<cid>").
function messengerCidOf(threadId) {
  const tid = String(threadId || "");
  return tid.indexOf("messenger:") === 0 ? tid.slice("messenger:".length) : tid;
}

// Probe every open, non-discarded messenger.com tab ONCE: which conversation it currently shows and which
// conversation rows its Chats grid holds. A stale pre-reload content script (no BENTO_MSGR_PROBE handler)
// never answers, so it is skipped -- exactly as the Messages ping does. Returns
// [{tabId, openCid, rowCids:Set, hasGrid}]; used to route each queued action to a tab that can actually see
// its conversation instead of the first tab found, which might be parked on /requests/ (a2795 live-QE #12).
async function probeMessengerTabs() {
  const tabs = await new Promise((resolve) => {
    chrome.tabs.query({ url: MESSENGER_MATCH }, (found) => {
      resolve(chrome.runtime.lastError ? [] : (found || []).filter((tab) => !tab.discarded));
    });
  });
  const out = [];
  for (const tab of tabs) {
    const probe = await new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => { if (!done) { done = true; resolve(null); } }, PING_TIMEOUT_MS);
      chrome.tabs.sendMessage(tab.id, { type: "BENTO_MSGR_PROBE" }, (resp) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(chrome.runtime.lastError || !resp || !resp.ok ? null : resp);
      });
    });
    if (probe) {
      out.push({
        tabId: tab.id,
        openCid: probe.openCid || "",
        rowCids: new Set(Array.isArray(probe.rowCids) ? probe.rowCids : []),
        hasGrid: !!probe.hasGrid,
        archived: !!probe.archived,
        navCid: probe.navCid || "",
      });
    }
  }
  return out;
}

// Pick the tabId that can drive an action against conversation ``cid``, or undefined when none can. A react
// targets a message bubble, so a tab already SHOWING the conversation is ideal (its bubbles are rendered);
// failing that, any tab whose Chats grid holds the row. The row may be virtualized out of the ~21-row window,
// so finally any tab WITH a Chats grid will do -- the content script scrolls the list to surface the row
// (a2795 live-QE #16). Only a tab with no grid at all (e.g. parked on /requests/) is unusable; when none has
// a grid we return undefined and the caller holds the action rather than failing it.
function pickMessengerTab(tabs, cid, isReact) {
  if (isReact) {
    const showing = tabs.find((t) => t.openCid === cid);
    if (showing) return showing.tabId;
  }
  const withRow = tabs.find((t) => t.rowCids.has(cid));
  if (withRow) return withRow.tabId;
  const withGrid = tabs.find((t) => t.hasGrid);
  return withGrid ? withGrid.tabId : undefined;
}

// Drain the Messenger account's queued actions, routing EACH to a tab that can see its conversation (not the
// first messenger.com tab found). A conversation no open tab shows is HELD (retry:true), never failed -- the
// tab may just be on a different view, and a dry-run must never be burned by routing (a2795 live-QE #12). A
// react goes out on its own handler; the row-menu actions ride BENTO_APPLY_ACTIONS, one at a time.
async function drainMessengerActions(address) {
  let actions = [];
  try {
    const res = await bentoFetch(ACTIONS_PENDING_PATH + "?account=" + encodeURIComponent(address));
    if (!res.ok) return;
    const payload = await res.json();
    actions = Array.isArray(payload.actions) ? payload.actions : [];
  } catch (err) {
    return;
  }
  if (!actions.length) return;
  const tabs = await probeMessengerTabs();
  for (const action of actions) {
    const cid = messengerCidOf(action.thread_id);
    const isReact = action.action === "react";
    // Unarchive navigates the whole tab to /archived/, so it does NOT need a tab showing this conversation or
    // holding its row (an archived chat has neither). Prefer a tab NOT sitting in an open conversation (so we
    // don't yank Scott's live chat out from under him), then any tab with a grid, then any answering tab.
    let tabId;
    if (action.action === "unarchive") {
      // A tab already on the Archived list comes first: an earlier try took it there. Then prefer a tab NOT in an
      // open conversation (navigating it to /archived/ never yanks Scott's live chat); only fall back to a
      // conversation tab when nothing else will do.
      const pick = tabs.find((t) => t.archived)
        || tabs.find((t) => !t.openCid && t.hasGrid)
        || tabs.find((t) => !t.openCid)
        || tabs.find((t) => t.hasGrid)
        || tabs[0];
      tabId = pick && pick.tabId;
    } else if (action.action === "delete") {
      // A delete first needs a Chats grid to confirm the chat isn't there; absent, the content script takes this
      // tab to /archived/ to check (and delete) the archived copy. Its continuation must go back to THAT tab --
      // the one on /archived/ whose marker names this chat (navCid) -- else a fresh delete goes to a grid tab.
      const cont = tabs.find((t) => t.archived && t.navCid === cid);
      tabId = cont ? cont.tabId : pickMessengerTab(tabs, cid, isReact);
    } else {
      tabId = pickMessengerTab(tabs, cid, isReact);
    }
    if (tabId === undefined) {
      // No open tab shows this conversation -> hold it (retry), never fail. Numeric-only diag.
      workerDiag("messenger-route", { step: "no-tab", react: isReact ? 1 : 0, tabCount: tabs.length });
      await reportActionResults(stampTurns([
        { id: action.id, ok: false, retry: true, error: "no open Messenger tab shows this conversation" },
      ], [action]));
      continue;
    }
    // Which tab was chosen, so a wrong-tab route is visible without logging any content (a2795 live-QE #16b).
    const pickedIdx = tabs.findIndex((t) => t.tabId === tabId);
    const chosen = tabs[pickedIdx];
    workerDiag("messenger-route", {
      step: "picked", react: isReact ? 1 : 0, tabIndex: pickedIdx, tabCount: tabs.length,
      hasGrid: chosen && chosen.hasGrid ? 1 : 0, rowFound: chosen && chosen.rowCids.has(cid) ? 1 : 0,
    });
    if (isReact) {
      await reportActionResults(stampTurns(await sendReact(tabId, action), [action]));
    } else {
      // Hold on a transport miss (like the Messages mirror): a dry-run or a reload race must not fail-and-
      // roll-back a Messenger write on a dropped reply.
      let results = await sendApply(tabId, [action]);
      if ((action.action === "unarchive" || action.action === "delete") && results.length && results[0].error === NO_TAB_ANSWER) {
        // Going to the Archived list reloaded the page and lost the request (an unarchive, or a delete checking
        // the archived copy): ask the page that loaded to carry on.
        await injectMessenger(tabId);
        results = await sendApply(tabId, [action]);
      }
      await reportActionResults(stampTurns(results, [action]));
    }
  }
}

// Put the content scripts into a Messenger tab that has just loaded. One still loading is left to answer later.
function injectMessenger(tabId) {
  return new Promise((resolve) => {
    chrome.scripting.executeScript({ target: { tabId: tabId }, files: ["common.js", "messenger-content.js"] }, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

// Ask the Messenger, Messages or Gmail tab to react to one message; resolve a single per-action result. A missing tab
// or timeout resolves as failed on Messenger (no retry: a react never double-fires). The Messages page reads
// whether the reaction is already there before pressing, so there a miss is safely held and asked again. dry_run rides through so the content
// script finds and verifies the emoji without clicking.
function sendReact(tabId, action) {
  const texts = action.source === "messages";
  const gmail = action.source === "gmail";
  // A transport miss is held (retry) for the sources whose tab may just be busy or reloading. Gmail's is too: each
  // try names the same message (gmail_id), so one that landed unheard isn't a second reaction.
  const retry = texts || gmail;
  // ``maybe_sent`` says a Gmail one may have landed all the same, so the server lets no other emoji go out (a2926).
  const missed = (error, delivered) => [{ id: action.id, ok: false, retry: retry, error: error, maybe_sent: (gmail && delivered) || undefined }];
  const reactType = gmail ? "BENTO_GMAIL_REACT" : texts ? "BENTO_REACT_MESSAGES" : "BENTO_REACT_MESSENGER";
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(missed("react timed out", true));
    }, texts ? MESSAGES_ACTION_MS : ACTIONS_APPLY_BASE_MS + ACTIONS_APPLY_PER_ACTION_MS);
    const react = {
      // The Gmail page knows a conversation by its bare id, like the message.
      thread_id: gmail ? String(action.thread_id || "").replace(/^gmail:/, "") : action.thread_id,
      source_message_id: action.source_message_id,
      emoji: action.emoji,
      dry_run: action.dry_run,
      remove: action.remove,
    };
    if (gmail) react.gmail_id = action.gmail_id;
    chrome.tabs.sendMessage(tabId, { type: reactType, react: react }, (resp) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const lost = chrome.runtime.lastError;
      if (lost || !resp) {
        // Chrome's word that no page was listening is the only proof that the page never had it.
        resolve(missed(NO_TAB_ANSWER, !(lost && /Receiving end does not exist/.test(lost.message))));
        return;
      }
      resolve([{ id: action.id, ok: !!resp.ok, retry: !!resp.retry, error: resp.error || "", maybe_sent: maybeSent(resp) }]);
    });
  });
}

// Ask the tab's content script to apply the actions; resolve its per-action results. A transport miss
// -- no content script answered (``chrome.runtime.lastError``), a malformed reply, or a timeout -- comes back
// retry:true, so the server HOLDS those actions with a backoff instead of spending a terminal try: a stale tab,
// a reload-timing race, or a dry-run never burns an action toward failed-and-rolled-back on a transport error.
function sendApply(tabId, actions, timeoutMs = ACTIONS_APPLY_BASE_MS + ACTIONS_APPLY_PER_ACTION_MS * actions.length) {
  return new Promise((resolve) => {
    let done = false;
    const missAll = (reason) => heldResults(actions, reason);
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(missAll("apply timed out"));
    }, timeoutMs);
    // A throw from the send itself (a dead tab, a probe that blows up) is just another transport miss:
    // resolve it as one so the caller still gets a result and keeps draining -- it never rejects and
    // aborts the per-action loop or stops the poll.
    try {
      chrome.tabs.sendMessage(tabId, { type: "BENTO_APPLY_ACTIONS", actions: actions }, (resp) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (chrome.runtime.lastError || !resp || !Array.isArray(resp.results)) {
          resolve(missAll(NO_TAB_ANSWER));
          return;
        }
        resolve(resp.results);
      });
    } catch (err) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(missAll("send threw"));
    }
  });
}

function heldResults(actions, reason) {
  return actions.map((a) => ({ id: a.id, ok: false, retry: true, error: reason }));
}

// The Gmail batches still being applied: batch -> {waiting: the actions not heard about, by id; heard}.
const gmailBatches = new Map();
let gmailBatchCount = 0;

// Have a Gmail tab apply a batch. It says how each conversation went as soon as it knows (BENTO_ACTIONS_DONE,
// below), so a page that is reloaded or slow halfway through loses only what it hadn't got to. That is held, not
// failed: Gmail may well have made the change, and the next try finds out. Resolves once all of it is reported.
async function applyInGmail(tabId, actions) {
  gmailBatchCount += 1;
  const batch = WORKER_STARTED + "-" + gmailBatchCount; // never the same as one from before a worker restart
  const waiting = new Map(actions.map((a) => [a.id, a]));
  await new Promise((resolve) => {
    let timer;
    const close = (results) => {
      clearTimeout(timer);
      gmailBatches.delete(batch);
      resolve(reportGmailResults(stampTurns(results, actions)));
    };
    const miss = (reason) => close(heldResults([...waiting.values()], reason));
    const heard = () => {
      clearTimeout(timer);
      timer = setTimeout(() => miss("waiting: Gmail hasn't answered yet"),
        ACTIONS_APPLY_BASE_MS + ACTIONS_APPLY_PER_ACTION_MS * waiting.size);
    };
    gmailBatches.set(batch, { waiting: waiting, heard: heard });
    heard();
    try {
      chrome.tabs.sendMessage(tabId, { type: "BENTO_APPLY_ACTIONS", batch: batch, actions: actions }, (resp) => {
        const results = !chrome.runtime.lastError && resp && Array.isArray(resp.results) ? resp.results : [];
        const last = results.filter((r) => waiting.has(r.id));
        last.forEach((r) => waiting.delete(r.id)); // an action the answer leaves out is held like one not answered
        close(last.concat(heldResults([...waiting.values()], "waiting: the Gmail tab didn't answer")));
      });
    } catch (err) {
      miss("waiting: the Gmail tab didn't answer");
    }
  });
}

// How one Gmail conversation went: ``done`` pairs each action as it was handed out with its result. Once the
// worker has given up on the batch, or been restarted, the action is held and may be under way again, so all that
// still counts is that it worked.
chrome.runtime.onMessage.addListener(function (message) {
  if (!message || message.type !== "BENTO_ACTIONS_DONE") return undefined;
  const open = gmailBatches.get(message.batch);
  const counted = message.done.filter(({ result }) => open || result.ok);
  if (open) {
    counted.forEach(({ action }) => open.waiting.delete(action.id));
    open.heard();
  }
  reportGmailResults(counted.flatMap(({ action, result }) => stampTurns([result], [action])));
  return undefined;
});

// Mirror every account's queued actions into the tabs that can carry them out.
async function drainActions() {
  oneAtATime(drainSlackReacts);
  oneAtATime(drainSlackChanges);
  if (underWay.has(drainActionsOnce)) workerDiag("action-drain", { step: "busy" });
  return oneAtATime(drainActionsOnce);
}

// Cheap when idle: the pending-accounts probe touches no tab unless something is queued.
async function drainActionsOnce() {
  let accounts = [];
  try {
    const res = await bentoFetch(ACTIONS_PENDING_ACCOUNTS_PATH);
    if (!res.ok) return;
    const payload = await res.json();
    accounts = Array.isArray(payload.accounts) ? payload.accounts : [];
  } catch (err) {
    return;
  }
  workerDiag("action-drain", { step: "accounts", count: accounts.length });
  if (!accounts.length) return;
  try {
    // Gmail accounts drain in their own signed-in Gmail tabs; the Messages and Messenger accounts drain in
    // the tab Scott already has open (their own apply path), and so does LinkedIn. A skipped account's actions stay queued (held), never fetched, so a
    // closed tab never fails them (the hold contract).
    const gmailAccounts = accounts.filter(isAddressAccount);
    if (gmailAccounts.length) {
      const tabs = await tabsByAccount(BENTO_DRIVERS.gmail);
      workerDiag("action-drain", { step: "tabs", count: tabs.size });
      for (const address of gmailAccounts) {
        const tabId = tabs.get(address);
        if (tabId !== undefined) await applyForAccount(tabId, address);
      }
    }
    if (accounts.includes(MESSAGES_ACCOUNT)) {
      // Route to a Messages tab that answers a ping, so a stale pre-reload tab never swallows the batch.
      // None answering (no tab open, or only a stale one) -> skip: the actions stay queued and held,
      // never fetched, never failed (the hold contract).
      const msgTab = (await findMessagesTab({ wake: true })).id;
      if (msgTab !== undefined) await applyForAccount(msgTab, MESSAGES_ACCOUNT, true);
    }
    if (accounts.includes(MESSENGER_ACCOUNT)) {
      // Route each Messenger action to a tab that can SEE its conversation; a tab parked on /requests/ (or
      // any tab not holding the row) can't drive the row menu or open the thread, so routing per-action --
      // not one tab for the whole batch -- is what makes the writes land (a2795 live-QE #12).
      await drainMessengerActions(MESSENGER_ACCOUNT);
    }
    if (accounts.includes(LINKEDIN_ACCOUNT)) await drainLinkedinActions();
  } catch (err) {
    console.warn("Bento: action drain failed", err);
  }
}

// --- Platform phrase search ----------------------------------------------------------------
// A search Scott runs in Bento for an exact phrase reaches the service itself for messages older than
// Bento's own window. The worker asks each account's driver to run the search in its tab (Gmail's own list
// query, Slack's search.messages, and the chat sources driving their site's own search UI), then ingests the
// hits as a normal batch. Driver-routed: the only per-source knowledge is drivers.js's `search`.

// The open tab to run an account's search in, routed by its driver -- it reads the live open-tab maps, so it
// lives here, not in the pure drivers.js table. Slack keeps its own workspace-scoped lookup (openSlackTabs,
// which skips asleep tabs and keeps an ambiguous still-loading one as a fallback); every other driver -- Gmail
// by address, the fixed chat sources (Messages/Messenger/LinkedIn) by their one account -- resolves through the
// shared tabsByAccount. Adding a searchable driver is a drivers.js `search` entry, not a change here.
async function searchTabFor(driverId, account) {
  if (driverId === "slack") {
    const tabs = await openSlackTabs(account);
    return tabs.length ? tabs[0].id : undefined;
  }
  return (await tabsByAccount(BENTO_DRIVERS[driverId])).get(account);
}

// Why searchTabFor found no tab: "asleep" when the service has one but Chrome has put it to sleep, else "no_tab".
// The two must not read alike: told to open Google Messages while its tab sleeps, Scott would open a second one
// and lose the paired session (a2943). Only for a service with one account: with several, the sleeping tab may be
// another account's. A tab that woke since counts as asleep too: he has one, so he must not open another.
async function noSearchTabReason(driver) {
  if (driver.account !== "fixed") return "no_tab";
  const tabs = await new Promise((resolve) => {
    chrome.tabs.query({ url: driver.match }, (found) => resolve(chrome.runtime.lastError ? null : found || []));
  });
  if (!tabs) return "failed"; // Chrome didn't say, so Bento can't claim there is none
  return tabs.length ? "asleep" : "no_tab";
}

async function drainSearches() {
  return oneAtATime(drainSearchesOnce);
}

// Cheap when idle: the pending-accounts probe touches no tab unless a search is waiting.
async function drainSearchesOnce() {
  let accounts = [];
  try {
    const res = await bentoFetch(SEARCH_PENDING_ACCOUNTS_PATH);
    if (!res.ok) return;
    const payload = await res.json();
    accounts = Array.isArray(payload.accounts) ? payload.accounts : [];
  } catch (err) {
    return;
  }
  if (!accounts.length) return;
  for (const account of accounts) {
    let queries = [];
    try {
      const res = await bentoFetch(SEARCH_PENDING_PATH + "?account=" + encodeURIComponent(account));
      if (!res.ok) continue;
      const payload = await res.json();
      queries = Array.isArray(payload.searches) ? payload.searches.map((s) => s && s.query).filter(Boolean) : [];
    } catch (err) {
      continue;
    }
    // Hand each query to its account's own turn and move on: the services search side by side, so a platform
    // slow to answer -- a tab that takes the full SEARCH_TIMEOUT_MS to reply, as Slack's did -- never holds up
    // the others, and each chip settles the moment ITS platform answers (a2973). a2968 gave only LinkedIn a
    // turn of its own, against one shared chain, so the other four still ran one after another and a single
    // 60 s no-answer delayed every platform behind it. The drain itself doesn't wait on the runs, so a fresh
    // search is never stuck behind LinkedIn's long walk either; the server pops each handed-out query, so a
    // later drain never double-runs one still in flight.
    for (const query of queries) queueSearch(account, query);
  }
}

// Each account runs its phrase searches on a turn of ITS OWN -- serial within the account (one search per tab
// at a time), concurrent across accounts, so no service waits on another (a2973, generalising a2968's single
// slow turn to every account). The chain is dropped once it drains so the map can't grow across many searches.
const searchTurns = new Map();
function queueSearch(account, query) {
  const prior = searchTurns.get(account) || Promise.resolve();
  const next = prior.then(() => runSearch(account, query)).catch((err) => {
    console.warn("Bento: search failed", err && err.name); // the error, never the phrase
  });
  searchTurns.set(account, next);
  next.finally(() => { if (searchTurns.get(account) === next) searchTurns.delete(account); });
}

// Reload a reloadable source's one asleep search tab in place and wait for its page back, so a search runs on it
// instead of dead-ending on "asleep" (a2976, a2981); returns whether a tab was woken. NEVER Google Messages:
// reloading it can evict Scott's phone pairing (#46), which is why callers gate on ``reloadOnUpdate``. A reloadable
// tab's content scripts re-run on the reload, so the caller just re-resolves the tab and asks again.
async function wakeSearchTab(driver) {
  const tabs = await new Promise((resolve) => {
    chrome.tabs.query({ url: driver.match }, (found) => resolve(chrome.runtime.lastError ? [] : found || []));
  });
  const asleep = tabs.find((tab) => isAsleep(tab));
  if (!asleep) return false;
  await wakeDiscardedTab(asleep.id);
  return true;
}

// Run one account's phrase search through its driver and ingest what the page found, like any scraped batch
// (the "search" view so the hits claim no inbox membership). A search is transient, not held and re-tried like
// an action -- Scott can simply search again -- so one that couldn't run is reported settled too, but as
// ``asked: false`` with a ``reason``, never as an honest-looking "0 found" (a2923, a2927): "no_tab" (the account
// has no open tab), "asleep" (it has one, but Chrome put it to sleep), "busy" (the tab stayed on one of Bento's own jobs), "no_answer" (the tab never replied) or
// "failed" (the page couldn't search: no search box, say). Only a driver that declares `search` reaches the tab
// lookup, one driver-routed call (searchTabFor); a source with `search` null (Google Messages: its web app
// has no message search, a2943) never does, so its tab is never driven for a search.
async function runSearch(account, query) {
  const driverId = bentoDriverIdForAccount(account);
  const driver = driverId ? BENTO_DRIVERS[driverId] : null;
  let rows = [];
  let unchecked = []; // conversations the service lists as matches, with no match to show, as {name, url, unread}
  let reason = driver && driver.search ? "no_tab" : "failed"; // why it wasn't searched; "" once it was
  try {
    let tabId;
    if (driver && driver.search) tabId = await searchTabFor(driverId, account);
    // A reloadable source (Messenger, LinkedIn) whose only tab is asleep: wake it in place and retry once, rather
    // than dead-ending on "asleep". Gated on reloadOnUpdate so Google Messages never reloads (#46), and on a fixed
    // account so a sleeping tab can't be another account's (a2943's rule for noSearchTabReason).
    if (driver && driver.search && tabId === undefined && driver.reloadOnUpdate && driver.account === "fixed") {
      if (await wakeSearchTab(driver)) tabId = await searchTabFor(driverId, account);
    }
    if (tabId !== undefined) {
      // ``account`` rides along for a driver whose search is per-account (Slack scopes its own search to it); a
      // fixed-account source (Gmail reads the one mailbox, the chat sources their one account) simply ignores it.
      const ask = () => messageTab(tabId, { type: driver.search.message, query: query, account: account }, driver.search.timeoutMs || SEARCH_TIMEOUT_MS);
      // The search read STARTS when we first ask the tab, before the page is driven and scraped: stamp it here
      // (a2985), not after, and keep it across the busy-retry loop -- a re-ask of the same search is one read.
      const observedAt = isoStamp(Date.now());
      // A tab busy with one of Bento's own jobs hasn't searched: ask again, for as long as such a job may take (a2916).
      const until = Date.now() + MESSAGES_ACTION_MS;
      let { resp } = await ask();
      while (resp && resp.error === "busy" && Date.now() < until) ({ resp } = await ask());
      rows = resp && Array.isArray(resp.rows) ? resp.rows : [];
      unchecked = resp && Array.isArray(resp.unchecked) ? resp.unchecked : [];
      if (resp && resp.home) bringLinkedinHome(tabId, resp.home, resp.at);
      // The phrase rides along so the server records these as hits for it: a deep-body match the platform
      // found but Bento holds only the preview of must still list (a2966). Over the loopback, never logged.
      if (rows.length) await postRows(account, rows, false, false, driverId, "search", query, observedAt);
      // Hits are hits, whatever else the tab said. Without any, only an answer free of an error is a real "0 found".
      if (rows.length) reason = "";
      else if (!resp) reason = "no_answer";
      else if (resp.error) reason = resp.error === "busy" ? "busy" : "failed"; // the page's own words stay in its console
      else reason = "";
    }
    if (reason === "no_tab") reason = await noSearchTabReason(driver);
  } catch (err) {
    // Whatever broke mid-search -- a postRows network blip, a tab call -- the search must still be reported
    // SETTLED below, or the page's chip spins "searching" forever (a2923); record it as a failed attempt.
    console.warn("Bento: search failed", err && err.name); // the error, never the phrase
    rows = [];
    unchecked = [];
    reason = "failed";
  }
  // The query rides back only to name which search; it is Scott's own phrase, over the loopback, never logged.
  const report = { account: account, query: query, found: rows.length, done: true };
  if (reason) Object.assign(report, { asked: false, reason: reason }); // a search that ran carries neither key
  else if (unchecked.length) report.unchecked = unchecked; // so the page doesn't say there are no older matches
  await postBestEffort(SEARCH_REPORT_PATH, report);
}

// --- Body backfill (fill real source for messages we only hold a shell for) -------------
//
// Most older Gmail rows were stored before "show original" was reliable, so they carry a
// composed-from-the-snippet eml and no real body -- which starves summaries and body search and
// makes opening one wait on a live fetch. Mirror the action-drain shape: a cheap pending-accounts
// probe opens a tab only when there's work, then we pull one small batch, fetch each via the om
// endpoint IN that account's tab, and post the source back. The server drops a row off the
// worklist the instant its body lands, so this is naturally resumable and newest-first.

// Ask the tab's content script to fetch source for one batch; resolve {bodies, attempted,
// rateLimited}. A missing tab or timeout resolves empty with rateLimited false (so a mere dropped
// tab doesn't trip the back-off), and the rows simply wait for the next pass.
function sendBackfill(tabId, bodies) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve({ bodies: [], attempted: 0, rateLimited: false, misses: [] });
    }, BODIES_FETCH_TIMEOUT_MS);
    chrome.tabs.sendMessage(tabId, { type: "BENTO_BACKFILL_BODIES", bodies: bodies }, (resp) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (chrome.runtime.lastError || !resp || !Array.isArray(resp.bodies)) {
        resolve({ bodies: [], attempted: 0, rateLimited: false, misses: [] });
        return;
      }
      resolve({
        bodies: resp.bodies,
        attempted: resp.attempted || 0,
        rateLimited: resp.rateLimited === true,
        misses: Array.isArray(resp.misses) ? resp.misses : []
      });
    });
  });
}

// Send message sources to Bento in as many requests as their size needs: it refuses a whole request over its
// limit, and every message in it with it. The content script has already cut any single source to fit.
async function reportBodies(address, bodies, misses) {
  const batches = [[]];
  let bytes = 0;
  for (const item of bodies) {
    const size = new TextEncoder().encode(JSON.stringify(item)).length;
    if (bytes && bytes + size > BODIES_REPORT_MAX_BYTES) {
      batches.push([]);
      bytes = 0;
    }
    batches[batches.length - 1].push(item);
    bytes += size;
  }
  for (const [i, batch] of batches.entries()) {
    const res = await bentoFetch(BODIES_REPORT_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // ``misses`` are rows fetched but unfillable (no usable source): reported so the server backs
      // them off after a few tries rather than re-handing them out forever (the empty-body loop).
      body: JSON.stringify({ account: address, bodies: batch, misses: i ? [] : misses })
    });
    // Not lost: the server hands these messages out again until it has their text.
    if (!res.ok) console.warn("Bento: " + batch.length + " message bodies refused with " + res.status);
  }
}

// Pull one batch of bodyless messages for this account, fetch their source in the open tab, and
// report what came back. Returns true to keep going, false to ask the caller to back off: a 429, or
// an empty run (fetches attempted but nothing usable came back) means Gmail is pushing back.
// ``opened``: the messages to fetch instead of a batch, for a conversation Scott has just opened.
async function backfillForAccount(tabId, address, opened) {
  let bodies = opened || [];
  if (!opened) try {
    const res = await bentoFetch(
      BODIES_PENDING_PATH + "?account=" + encodeURIComponent(address)
    );
    if (!res.ok) return true;
    const payload = await res.json();
    bodies = Array.isArray(payload.bodies) ? payload.bodies : [];
  } catch (err) {
    return true;
  }
  if (!bodies.length) return true; // nothing pending for this account
  const r = await sendBackfill(tabId, bodies);
  const misses = Array.isArray(r.misses) ? r.misses : [];
  if (r.bodies.length || misses.length) {
    try {
      await reportBodies(address, r.bodies, misses);
    } catch (err) {
      console.warn("Bento: body-backfill report failed", err);
    }
  }
  // Back off only on explicit rate-limiting (429). An empty run is NOT a reason to pause: the server
  // stamps each handed-out batch and orders the worklist untried-first, so the next cycle gets a
  // different batch -- un-fetchable rows rotate to the back rather than wedging the whole backfill.
  if (r.rateLimited) return false;
  return true;
}

// One pass of the backfill: find accounts with bodyless mail, open each account's tab once, fill a
// batch. Cheap when idle -- the probe opens no tab unless something needs a body. Honours a
// back-off window set after a 429 / empty run so we never hammer Gmail under pushback.
// Asked for again during a pass, it does not run twice: one batch an alarm is as fast as Gmail should be read.
async function drainBodies() {
  if (!underWay.has(drainBodiesOnce)) await oneAtATime(drainBodiesOnce);
}

// The conversation Scott has just opened, where Bento holds only a preview of it: fetch its text now rather than at
// the backfill's turn (a2978). The latest message goes first and alone, since it is the one Reply answers. Every open tab
// relays the same Refresh, and the server hands each message out once, so this needs no turn of its own. It runs
// through a back-off: it is one message he is waiting for, not a batch.
async function fetchOpenedBodies() {
  const res = await bentoFetch(BODIES_WANTED_PATH);
  if (!res.ok) return;
  const { wanted } = await res.json();
  if (!Array.isArray(wanted) || !wanted.length) return;
  const tabs = await tabsByAccount(BENTO_DRIVERS.gmail);
  for (const { account, bodies } of wanted) {
    const tabId = tabs.get(account);
    if (tabId === undefined) continue;
    for (const batch of [bodies.slice(0, 1), bodies.slice(1)]) {
      if (batch.length && !(await backfillForAccount(tabId, account, batch))) {
        await backOffBodies();
        return;
      }
    }
  }
}

function backOffBodies() {
  return chrome.storage.session.set({ bentoBodyBackoffUntil: Date.now() + BODIES_BACKOFF_MS });
}

async function drainBodiesOnce() {
  const { bentoBodyBackoffUntil = 0 } = await chrome.storage.session.get("bentoBodyBackoffUntil");
  if (Date.now() < bentoBodyBackoffUntil) return;
  let accounts = [];
  try {
    const res = await bentoFetch(BODIES_PENDING_ACCOUNTS_PATH);
    if (!res.ok) return;
    const payload = await res.json();
    accounts = Array.isArray(payload.accounts) ? payload.accounts : [];
  } catch (err) {
    return;
  }
  if (!accounts.length) return;
  try {
    const tabs = await tabsByAccount(BENTO_DRIVERS.gmail);
    for (const address of accounts) {
      const tabId = tabs.get(address);
      if (tabId === undefined) continue;
      const keepGoing = await backfillForAccount(tabId, address);
      if (!keepGoing) {
        await backOffBodies();
        break;
      }
    }
  } catch (err) {
    console.warn("Bento: body backfill failed", err);
  }
}

// --- Outbound sends ----------------------------------------------------------------------
//
// Slack sends go through the open Slack tab's composer. Gmail sends wait in Bento's queue (untouched,
// never handed out) until they go through Gmail's own send request like every other Gmail change;
// the compose and reply tabs that used to send them are gone.

let savingGmailDrafts = false;

// Trigger the Slack web-API backfill in an open Slack tab (best-effort, fire-and-forget). The
// backfill itself runs read-only in slack-api.js: it enumerates the window's DMs/mentions via
// search.messages, completes threads via conversations.replies, and ingests under the resolved
// account. The worker only pokes it; it reports its own counts to /api/diag. No token ever leaves
// the tab. Resolves true when the trigger was delivered (not when the backfill finishes), and false
// when the tab doesn't answer in time: a sleeping tab must not hold the Gmail reads that wait on this.
function runSlackBackfill() {
  return pokeSlack("BENTO_SLACK_BACKFILL", "");
}

// It goes to a tab that answers: one that has gone quiet (frozen, say) would swallow the read without a word.
async function pokeSlack(type, account) {
  const ranked = await rankSlackTabs(account, "");
  const [best] = ranked;
  const taken = !!best && !!best.look && !!(await messageTab(best.tab.id, { type: type }, PING_TIMEOUT_MS)).resp;
  const seen = slackTabCounts(ranked);
  if (!taken || seen.tabsQuiet) workerDiag("slack-read", Object.assign({ light: type === "BENTO_SLACK_LIGHT" ? 1 : 0, taken: taken ? 1 : 0 }, seen));
  return taken;
}

// The Messenger and LinkedIn drafts whose words a tab has said it is about to type. The page waits for this answer before it
// types, so a draft that isn't here was never typed.
const typedDrafts = new Set();
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || (message.type !== "BENTO_MSGR_TYPING" && message.type !== "BENTO_LI_TYPING")) return;
  typedDrafts.add(message.id);
  sendResponse({ ok: true });
});

// Whether an answer says Send may have been pressed with nothing to confirm it: true, or left out of the report. The
// server then asks Scott to look first and never sends it again by itself.
function maybeSent(answer) {
  return answer.maybe_sent === true || undefined;
}

// Send one draft through a Messenger tab, which verifies the conversation and that the message shows in it. A tab
// that is loading loses the request or its answer. If the words were never typed it is asked once more, with the
// scripts injected, and then the draft waits; once they may have gone, it is never sent again on its own, and
// ``maybe_sent`` says so.
async function sendMessengerDraft(tabId, draft) {
  typedDrafts.delete(draft.id);
  const ask = () => new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, { type: "BENTO_SEND_MESSENGER", draft: draft }, (resp) => {
      resolve(chrome.runtime.lastError || !resp ? null : resp);
    });
  });
  let reply = await ask();
  if (!reply && !typedDrafts.has(draft.id)) {
    await injectMessenger(tabId); // still loading: the question below finds nobody, and the draft waits
    reply = await ask();
  }
  if (reply) return { ok: !!reply.ok, retry: !!reply.retry, error: reply.error || "", maybe_sent: maybeSent(reply) };
  return typedDrafts.has(draft.id)
    ? { ok: false, maybe_sent: true, error: "no answer from Messenger; check it before sending again" }
    : { ok: false, retry: true, error: "waiting for the Messenger tab to load" };
}

// The Slack web-client deep link for a draft's conversation: a channel thread opens the thread pane
// (/client/<team>/<channel>/thread/<channel>-<rootTs>), a DM/group DM opens the conversation
// (/client/<team>/<conv>). "" when we can't build one (no team, or no conv id on the draft).
function slackDeepLink(team, draft) {
  const conv = draft.slack_conv_id || "";
  if (!team || !conv) return "";
  const base = "https://app.slack.com/client/" + team + "/" + conv;
  const want = draft.slack_channel || "";
  const isRootTs = /^\d+\.\d+$/.test(want);
  return isRootTs ? base + "/thread/" + conv + "-" + want : base;
}

// The redacted shape of the deep link we would build for a draft -- path only, every id replaced by a
// fixed token like <ws> -- so the send diagnostic can show the target form without ever logging a
// workspace, conversation or thread id. "" when there is no conversation id to open.
function slackDeepLinkShape(draft) {
  if (!(draft.slack_conv_id || "")) return "";
  return /^\d+\.\d+$/.test(draft.slack_channel || "")
    ? "/client/<ws>/<chan>/thread/<chan>-<ts>"
    : "/client/<ws>/<conv>";
}

// The workspace id from a Slack client URL: the first path segment after /client/. It is a team id
// (T…) on a standalone workspace, or an org/enterprise id (E…) on Enterprise Grid -- Scott's is an E,
// which an earlier T-only match missed, so the deep link was never built and the tab never navigated.
function slackWorkspaceOf(url) {
  return ((url || "").match(/\/client\/([A-Z0-9]+)/i) || [])[1] || "";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Navigate a tab to url. Resolves true once it finishes loading, false on an error or after ``timeoutMs``.
function navigateTab(tabId, url, timeoutMs) {
  return new Promise((resolve) => {
    const done = (loaded) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve(loaded);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    function onUpdated(id, info) {
      if (id === tabId && info.status === "complete") done(true);
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.update(tabId, { url: url }, () => {
      if (chrome.runtime.lastError) done(false);
    });
  });
}

// The Slack tabs that could be driven for an account: those it syncs from, matched by its learned url
// (accountUrlOf) once known, else by the workspace id in the address (a standalone workspace's id IS the
// account id). A sleeping tab has no page to answer, so it is never offered. A tab that POSITIVELY belongs to
// another workspace is never returned -- driving it would cross the account boundary. The fallback, when no tab
// matches exactly, is the tabs that aren't another workspace's (an ambiguous or still-loading tab with no
// /client/<id> yet); with no account at all to scope by, every live tab is fair game.
async function openSlackTabs(account) {
  const driver = BENTO_DRIVERS.slack;
  const cached = cachedAccounts().find((a) => a.address === account);
  const url = (cached && cached.url) || "";
  const found = await new Promise((resolve) => {
    chrome.tabs.query({ url: SLACK_MATCH }, (tabs) => resolve(chrome.runtime.lastError ? [] : tabs || []));
  });
  const live = found.filter((tab) => !isAsleep(tab));
  // This account's workspace id, whether ``account`` is the bare id or its /client/<id> URL. Keep out any tab
  // whose address names a DIFFERENT workspace; an address that names none (loading, or not a /client/ page)
  // stays in as an ambiguous fallback, so a still-loading tab is never dropped.
  const acctWs = slackWorkspaceOf(account) || account;
  const scoped = live.filter((tab) => {
    const ws = slackWorkspaceOf(tab.url);
    return !(ws && acctWs && ws !== acctWs);
  });
  const mine = scoped.filter((tab) => url
    ? driver.accountUrlOf(tab.url) === url
    : (account && slackWorkspaceOf(tab.url) === account));
  return mine.length ? mine : scoped;
}

// Every Slack tab with what it says about conversation ``cid`` (``look``, null when it doesn't answer),
// best one to drive first: idle with that conversation open, then idle, then reading, then in use, then not answering.
// Scott can have several open, and one that is busy or asleep must not stand in the way of another that
// would do. A tab without scripts (open since before the extension was updated) gets them put in first.
// In a page that has no size (one that has never been shown) Slack draws no thread, and its emoji picker has been
// seen not to open. Such a tab comes after its equals, and when the job ``needsSize`` after every tab that has one.
// ``want``, for a send: where it goes (a conversation, or a thread's root), to hear of unsent words there.
async function rankSlackTabs(account, cid, needsSize, want) {
  const message = { type: "BENTO_SLACK_LOOK", cid: cid, want: want || "" };
  const looked = await Promise.all((await openSlackTabs(account)).map(async (tab) => {
    let answer = await messageTab(tab.id, message, PING_TIMEOUT_MS);
    if (answer.absent && (await injectSlackScripts(tab.id))) answer = await messageTab(tab.id, message, PING_TIMEOUT_MS);
    return { tab: tab, look: answer.resp };
  }));
  const rank = ({ look }) => (!look ? 100 : (look.sized ? 0 : needsSize ? 50 : 2)
    + (look.busy ? 10 : 0) + (look.reading ? 5 : 0) + (look.open ? 0 : 1));
  return looked.sort((a, b) => rank(a) - rank(b));
}

// The ranked tabs in numbers, for the diagnostics, with what Chrome says about those that didn't answer.
function slackTabCounts(ranked) {
  const quiet = ranked.filter(({ look }) => !look).map(({ tab }) => tab);
  const count = (test) => quiet.filter(test).length;
  return { tabs: ranked.length, tabsBusy: ranked.filter(({ look }) => look && look.busy).length,
    tabsUnsized: ranked.filter(({ look }) => look && !look.sized).length, tabsQuiet: quiet.length,
    quietFrozen: count((tab) => tab.frozen), quietDiscarded: count((tab) => tab.discarded),
    quietLoading: count((tab) => tab.status === "loading"), quietUnloaded: count((tab) => tab.status === "unloaded") };
}

// Put the content scripts into a Slack tab that has none. Resolves whether they went in.
function injectSlackScripts(tabId) {
  return within(INJECT_TIMEOUT_MS, false, (done) => {
    chrome.scripting.executeScript({ target: { tabId: tabId }, files: ["common.js", "slack-content.js", "slack-api.js"] },
      () => done(!chrome.runtime.lastError));
  });
}

// One message to a tab: its answer (``resp``, null when none came in time), and whether that is because no script
// was there to receive it (``absent``), or it was there and the page has since gone (``lost``, true for both).
function messageTab(tabId, message, timeoutMs) {
  return within(timeoutMs, { resp: null, absent: false, lost: false }, (done) => {
    chrome.tabs.sendMessage(tabId, message, (resp) => {
      const failure = chrome.runtime.lastError ? String(chrome.runtime.lastError.message || "") : "";
      done({ resp: failure ? null : resp || null, absent: /Receiving end does not exist/i.test(failure), lost: !!failure });
    });
  });
}

// Ask a Slack tab's content script to send the draft, injecting the scripts first if the tab has none.
// The draft is handed over a second time ONLY when nothing was there to receive the first: a tab that
// took the draft and then went quiet may have sent it, and asking again could post it twice.
// ``inPage``: open its conversation or thread without loading the page again; ``unopened`` in the answer says that couldn't be done.
async function slackSendViaTab(tabId, draft, deadline, inPage) {
  const message = { type: "BENTO_SEND_SLACK", draft: draft, deadline: deadline, inPage: inPage };
  const timeoutMs = SLACK_SEND_TIMEOUT_MS + SLACK_CANCEL_GRACE_MS; // the caller calls it off before this
  let answer = await messageTab(tabId, message, timeoutMs);
  if (answer.absent && (await injectSlackScripts(tabId))) answer = await messageTab(tabId, message, timeoutMs);
  if (answer.absent) return { ok: false, error: "Slack tab unreachable; nothing was sent" };
  const resp = answer.resp;
  if (!resp) return { ok: false, maybe_sent: true, error: "no answer from the Slack tab; check Slack before retrying" };
  return { ok: !!resp.ok, error: resp.error || "", retry: !!resp.retry, maybe_sent: maybeSent(resp), unopened: !!resp.unopened,
    diag: resp.diag };
}

// Send one Slack draft (best-effort, verifies, fails safe). Bento opens the draft's conversation in the
// Slack tab itself -- Scott never pre-opens a thread -- has the content script type and send it, then
// returns the tab to where it was. A send that does not confirm within SLACK_SEND_TIMEOUT_MS is CALLED
// OFF in the tab, not merely given up on here, and goes back to a draft with the reason: a message
// reported as failed must not go out later, when Scott may already have retried it. ``retry``: Slack was in use, so
// nothing was typed and the draft waits. ``maybe_sent``: it may have gone out, and nothing showed that it did.
async function sendSlackDraft(queued) {
  const { draft, error } = await slackDraftWithPlace(queued);
  if (error) return { ok: false, error: error + "; nothing was sent" };
  const sent = await onSlackTab((visit) => sendOnSlackTab(draft, visit));
  if (sent.retry) sendAgainSoon();
  const isThread = /^\d+\.\d+$/.test(draft.slack_channel || "");
  if (!sent.ok || !draft.slack_conv_id || !(isThread || draft.slack_channel === draft.slack_conv_id)) return sent;
  if (!isThread && /^#/.test(draft.to || "")) return sent; // Compose into a whole channel: only a DM is read back whole
  // Have it read back into Bento, and anything new with it. The conversation is written down first: the tab is
  // on its way back to where it was, and the page that takes the request may not be the last (slack-api.js
  // looks at what is written down each time it loads, and strikes it out). Only ids are kept, until they are read.
  // Each send is an entry of its own, since a list that worker and page both rewrote could lose one. The message has
  // gone out: whatever goes wrong here must not make it look unsent, or it would be sent again.
  try {
    const at = Date.now();
    await chrome.storage.local.set({ ["bentoSlackSent:" + draft.id + ":" + at]: { account: draft.account,
      cid: draft.slack_conv_id, root: isThread ? draft.slack_channel : "",
      dm: draft.thread_id === "slack:" + draft.slack_conv_id, at: at } }); // a thread in a DM belongs to that DM (a2910)
  } catch (err) {
    workerDiag("slack-readback", { ok: false, error: String(err) }); // the next light read may still find it
  }
  readSlackLightly(draft.account);
  return sent;
}

// A draft to someone picked from Slack's people search ("slack:new:<member id>") names no conversation yet: the DM with
// that person is opened now that Scott has pressed Send, and the draft goes into it like any other. Resolves
// ``{draft}``, or ``{error}`` when Slack gave no DM with them (a2941).
async function slackDraftWithPlace(draft) {
  const threadId = draft.thread_id || "";
  if (!threadId.startsWith("slack:new:")) return { draft: draft };
  const [, user] = /^slack:new:([A-Z0-9]+)$/.exec(threadId) || [];
  if (!user) return { error: "Bento can't tell who this is for" };
  const opened = await askSlack(draft.account, { type: "BENTO_SLACK_DM", user: user });
  if (!opened.ok || !opened.cid) return { error: opened.error || "Slack didn't open the conversation" };
  return { draft: { ...draft, thread_id: "slack:" + opened.cid, slack_conv_id: opened.cid, slack_channel: opened.cid } };
}

// Ask Slack something through any of the account's tabs that answers; nothing in the page moves (slack-content.js
// SLACK_CHANGES). Resolves its answer, or ``{ok: false, error}``.
async function askSlack(account, question) {
  const [best] = await rankSlackTabs(account, "", false);
  if (!best) return { ok: false, error: "no open Slack tab" };
  if (!best.look) return { ok: false, error: "no answer from the Slack tab" };
  const message = { ...question, account: account, deadline: Date.now() + SLACK_ACT_TIMEOUT_MS };
  const { resp } = await messageTab(best.tab.id, message, SLACK_ACT_TIMEOUT_MS);
  return resp || { ok: false, error: "Slack went quiet" };
}

// Try the sends that had to wait again shortly: one look for all of them.
let sendingAgain = null;
function sendAgainSoon() {
  if (sendingAgain) return;
  sendingAgain = setTimeout(() => {
    sendingAgain = null;
    drainSends();
  }, SLACK_SEND_AGAIN_MS);
}

// Ask for the light read once the Slack tab is free: a send moving it would cut the read off.
function readSlackLightly(account) {
  return onSlackTab(() => pokeSlack("BENTO_SLACK_LIGHT", account));
}

async function sendOnSlackTab(draft, visit) {
  // Content-free per-stage flags (plus the redacted deep-link shape, never a workspace, conversation or
  // thread id or any message text): where a send stalls shows up in /api/diag without leaking anything.
  const diag = {
    draft: draft.id, tabFound: 0, teamFound: 0, deepLink: slackDeepLinkShape(draft),
    openedInPage: 0, navIssued: 0, urlAfterNavOk: 0, editorFound: 0, draftsListed: 0, textVerified: 0,
    sendClicked: 0, composerCleared: 0,
  };
  const finish = (r) => {
    workerDiag("slack-send", Object.assign(diag, r.diag));
    return { ok: r.ok, error: r.error || "", retry: !!r.retry, maybe_sent: maybeSent(r) };
  };
  const hold = (reason) => {
    diag.hold = SLACK_HOLDS[reason];
    return finish({ ok: false, retry: true, error: reason });
  };
  const deadline = Date.now() + SLACK_SEND_TIMEOUT_MS; // finding the tab counts too
  const conv = draft.slack_conv_id || "";
  // The page knows what it is showing, and can often open the conversation or thread as it stands: that takes it a
  // moment, where loading Slack again takes 4 to 9 s. So the address is only loaded when the page says it couldn't, or
  // doesn't answer (a2955, a2964). Even during a read: a full one can take minutes, and the page that loads next takes
  // up again what this one left unread (slack-api.js catchUp).
  const isThread = /^\d+\.\d+$/.test(draft.slack_channel || "");
  const ranked = await rankSlackTabs(draft.account, conv, isThread, draft.slack_channel || conv);
  Object.assign(diag, slackTabCounts(ranked));
  if (!ranked.length) return finish({ ok: false, error: "no open Slack tab" });
  // Slack keeps one draft per conversation for all its tabs, but a tab doesn't always show what was typed in another.
  // Sending from any of them clears it, so words in one stop the send in all (a2904).
  if (ranked.some(({ look }) => look && look.unsent)) {
    return finish({ ok: false, error: "that Slack conversation has unsent text in it; send or clear it in Slack first" });
  }
  const { tab, look } = ranked[0];
  diag.tabFound = 1;
  if (isThread && look && !look.sized) {
    return finish({ ok: false, error: "Slack can't open a thread in a tab that hasn't been shown yet; open the Slack tab once, then send again" });
  }
  if (look && look.busy) return hold("Slack is in use");
  const priorUrl = tab.url || "";
  const team = slackWorkspaceOf(priorUrl);
  diag.teamFound = team ? 1 : 0;
  const target = slackDeepLink(team, draft);
  const openConv = ((priorUrl.match(/\/client\/[^/]+\/([A-Z0-9]+)/i) || [])[1] || "");
  const inPage = !!target && !!look;
  let navigated = !!target && !inPage && (isThread || openConv !== conv);

  const drive = async () => {
    if (inPage) {
      const answer = await slackSendViaTab(tab.id, draft, deadline, true);
      if (!answer.unopened || Date.now() > deadline) return answer;
      navigated = true;
    }
    if (navigated) {
      diag.navIssued = 1;
      if (!(await navigateTab(tab.id, target, SLACK_SEND_TIMEOUT_MS))) {
        return { ok: false, error: "Slack didn't finish loading in time; nothing was sent" };
      }
      // Whether the page landed on the conversation (Slack can bounce a path change); a flag only.
      diag.urlAfterNavOk = (await tabUrl(tab.id)).indexOf("/" + conv) !== -1 ? 1 : 0;
    }
    return slackSendViaTab(tab.id, draft, deadline, false);
  };
  const sending = drive().catch((e) => (
    { ok: false, error: "Slack send failed: " + (e && e.message ? e.message : String(e)) }));
  let r = await Promise.race([sending, sleep(deadline - Date.now())]);
  if (!r) {
    chrome.tabs.sendMessage(tab.id, { type: "BENTO_CANCEL_SLACK", id: draft.id }, () => { void chrome.runtime.lastError; });
    r = await Promise.race([sending, sleep(SLACK_CANCEL_GRACE_MS)])
      || { ok: false, maybe_sent: true, error: "Slack send timed out; check Slack before retrying" };
  }
  if (navigated && priorUrl) visit.returning = returnSlackTab(tab.id, conv, priorUrl, r.ok);
  else if (inPage) visit.returning = sleep(SLACK_BACK_MS);
  return finish(r);
}

// Slack's name for each reaction Bento offers (models.py SLACK_REACTIONS), without variation selectors.
const SLACK_REACTION_NAMES = { "\u{1F44D}": "+1", "\u2764": "heart", "\u{1F602}": "joy", "\u{1F389}": "tada",
  "\u{1F440}": "eyes", "\u2705": "white_check_mark" };

const slackReactionName = (emoji) => SLACK_REACTION_NAMES[String(emoji).replace(/\ufe0f/g, "")];

// Why a try was held, as the number the diagnostic carries.
const SLACK_HOLDS = { "no open Slack tab": 1, "no answer from the Slack tab": 2, "Slack is in use": 3,
  "Slack went quiet": 6 };

// What the Slack page is asked for one thing done in Bento, or null for what Bento can't do there.
function slackChange(action) {
  const conv = action.slack_conv_id || (/^slack:([A-Z0-9]+)$/.exec(action.thread_id) || [])[1]; // a DM or group DM
  if (!conv) return null;
  const want = { account: action.account, cid: conv, deadline: Date.now() + SLACK_ACT_TIMEOUT_MS };
  const verb = action.action;
  if (verb === "read" || verb === "unread") return { type: "BENTO_SLACK_MARK", ...want, read: verb === "read" };
  if (verb === "archive" || verb === "unarchive") return { type: "BENTO_SLACK_ARCHIVE", ...want, open: verb === "unarchive" };
  const name = verb === "react" ? slackReactionName(action.emoji) : "";
  return name ? { type: "BENTO_SLACK_REACT", ...want, ts: action.source_message_id, name: name, remove: action.remove === true,
    replaces: (action.replaces || []).map(slackReactionName).filter(Boolean) } : null;
}

// Do in Slack one thing done in Bento: a reaction, or a DM or group DM read, unread, archived or brought back. Any tab
// that answers will do, even one being read or used, or never shown: Slack is asked directly (slack-api.js), and
// nothing in the page moves.
async function changeInSlack(action) {
  const diag = { action: action.id, verb: action.action, remove: action.remove ? 1 : 0, replaces: (action.replaces || []).length, hold: 0 };
  const finish = (r) => {
    workerDiag("slack-act", diag);
    return { id: action.id, ok: r.ok === true, retry: !!r.retry, error: r.error || "" };
  };
  const hold = (reason) => {
    diag.hold = SLACK_HOLDS[reason];
    return finish({ retry: true, error: reason });
  };
  if (!slackChange(action)) return finish({ error: "Bento can't do that in Slack" });
  const ranked = await rankSlackTabs(action.account, "", false);
  Object.assign(diag, slackTabCounts(ranked));
  if (!ranked.length) return hold("no open Slack tab");
  if (!ranked[0].look) return hold("no answer from the Slack tab");
  const { resp } = await messageTab(ranked[0].tab.id, slackChange(action), SLACK_ACT_TIMEOUT_MS);
  return resp ? finish(resp) : hold("Slack went quiet");
}

// A Slack workspace's account: neither a mailbox nor one of the chat sources that has a fixed name.
function isSlackAccount(account) {
  return !isAddressAccount(account) && ![MESSAGES_ACCOUNT, MESSENGER_ACCOUNT, LINKEDIN_ACCOUNT].includes(account);
}

// What is queued for Slack goes out in lines of its own, reactions in one and the rest in the other: the other
// services' queue can wait minutes on a tab, and nothing here has to.
const drainSlackReacts = () => drainSlack((pending) => pending.slack_reacts || [], "only");
const drainSlackChanges = () => drainSlack((pending) => (pending.accounts || []).filter(isSlackAccount), "none");

async function drainSlack(accountsIn, reacts) {
  let accounts;
  try {
    const res = await bentoFetch(ACTIONS_PENDING_ACCOUNTS_PATH);
    if (!res.ok) return;
    accounts = accountsIn(await res.json());
  } catch (err) {
    console.warn("Bento: could not ask what is waiting for Slack", err);
    return;
  }
  for (const account of accounts) {
    if (!(await openSlackTabs(account)).length) continue; // it stays queued in Bento until there is one
    for (const action of await pendingSlackActions(account, reacts)) {
      const result = await changeInSlack(Object.assign({ account: account }, action));
      await reportActionResults(stampTurns([result], [action]));
    }
  }
}

// Sends and light reads use the one Slack tab, so they take turns, and a turn lasts until the tab is back
// where it was (``visit.returning``): starting sooner would have it pulled out from under the next one.
// The caller gets its answer without waiting for that. ``visit.done`` settles once the answer is known.
let slackTurn = Promise.resolve();

async function onSlackTab(job) {
  const before = slackTurn;
  let release;
  slackTurn = new Promise((resolve) => { release = resolve; });
  await before;
  let done;
  const visit = { returning: null, done: new Promise((resolve) => { done = resolve; }) };
  try {
    return await job(visit);
  } finally {
    done();
    Promise.resolve(visit.returning).then(release, release);
  }
}

// What is queued for one Slack account: its reactions ("only") or all the rest ("none").
async function pendingSlackActions(address, reacts) {
  try {
    const res = await bentoFetch(ACTIONS_PENDING_PATH + "?account=" + encodeURIComponent(address) + "&reacts=" + reacts);
    return res.ok ? (await res.json()).actions || [] : [];
  } catch (err) {
    console.warn("Bento: could not read the Slack actions", err);
    return [];
  }
}

// Put the Slack tab back where it was, unless Scott has since moved it somewhere else himself, or is using it there.
async function returnSlackTab(tabId, conv, priorUrl, sent) {
  if (sent) await sleep(SLACK_SETTLE_MS);
  const { resp } = await messageTab(tabId, { type: "BENTO_SLACK_LOOK", cid: conv }, PING_TIMEOUT_MS);
  if (resp && resp.busy) return;
  if ((await tabUrl(tabId)).indexOf("/" + conv) !== -1) await navigateTab(tabId, priorUrl, SLACK_RETURN_TIMEOUT_MS);
}

// The current url of a tab (best-effort; "" if it is gone). Used only to flag whether a navigation
// landed, never to log the url.
function tabUrl(tabId) {
  return new Promise((resolve) => {
    chrome.tabs.get(tabId, (t) => {
      resolve(chrome.runtime.lastError || !t ? "" : (t.url || ""));
    });
  });
}

// The Gmail sends under way: attempt -> whether its tab has said it is about to press Send.
const gmailSends = new Map();
let gmailSendCount = 0;

// A Gmail tab asks before it presses Send. The answer is no once the worker has given up on that attempt, or has
// been restarted since: the message is then back in the queue, and pressing would send it twice.
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "BENTO_GMAIL_PRESSING") return undefined;
  const going = gmailSends.has(message.attempt);
  if (going) gmailSends.set(message.attempt, true);
  sendResponse({ ok: going });
  return undefined;
});

// Send one Gmail draft through that account's already-open Gmail tab (never a new tab), driving
// Gmail's own compose. Resolves {ok, retry, error, maybe_sent}; retry means nothing was sent and it can wait for a
// better moment, maybe_sent that Send may have been pressed and Scott has to look.
async function sendGmailInTab(tabId, draft) {
  gmailSendCount += 1;
  const attempt = WORKER_STARTED + "-" + gmailSendCount;
  gmailSends.set(attempt, false);
  const resp = await within(GMAIL_SEND_TIMEOUT_MS, null, (done) => {
    chrome.tabs.sendMessage(tabId, { type: "BENTO_SEND_GMAIL", attempt: attempt, draft: draft }, (answer) => {
      done(chrome.runtime.lastError ? null : answer);
    });
  });
  const pressing = gmailSends.get(attempt);
  gmailSends.delete(attempt);
  if (resp) {
    return { ok: !!resp.ok, retry: !!resp.retry, error: resp.error || "", copy_gone: !!resp.copy_gone, maybe_sent: maybeSent(resp) };
  }
  return pressing
    ? { ok: false, maybe_sent: true, error: "no answer from the Gmail tab; check Sent before retrying" }
    : { ok: false, retry: true, error: "waiting for the Gmail tab to load" };
}

// Whether an account is switched on in Bento's Settings: "On", "Off", or "BentoDown" when it can't be asked.
// The Messages history walk checks before opening anything, so that switch stops it.
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "BENTO_ACCOUNT_STATE") return undefined;
  // Refresh the shared cache here too, so a content script's check keeps the worker's tab matching current.
  refreshAccountsCache().then((ok) => {
    if (!ok) {
      sendResponse("BentoDown");
      return;
    }
    // The cache holds only approved accounts (one awaiting approval is listed under ``pending``).
    const found = cachedAccounts().find((account) => account.address === message.account);
    sendResponse(found && found.enabled ? "On" : "Off");
  });
  return true;
});

// How many days back Bento keeps an account's messages (0 = all of them), or null when it can't say: the
// account is new, or Bento is down. The Slack history search and the LinkedIn history walk ask before every run.
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "BENTO_LOOKBACK") return undefined;
  bentoFetch("/api/accounts").then((res) => res.json()).then((listed) => {
    const found = listed.accounts.find((account) => account.address === message.account);
    const days = found && found.lookback_days_effective;
    sendResponse(Number.isInteger(days) && days >= 0 ? days : null);
  }).catch((err) => {
    console.warn("Bento: could not read the account's lookback", err);
    sendResponse(null);
  });
  return true;
});

// Runs in the Google Messages page's own world: paste the words into its message box, which its own paste handler
// takes in whether or not the window is in front. Scott can switch conversations while this is on its way, so it checks
// in the same step that the address and the box are still that conversation's, and that the box is still empty. Returns
// whether it pasted.
function pasteIntoMessagesBox(words, conversation, label) {
  const box = document.querySelector("[data-e2e-message-input-box]");
  const open = (location.pathname.match(/conversations\/([^/?#]+)/) || [])[1];
  if (!box || !conversation || open !== conversation) return false;
  if ((box.getAttribute("aria-label") || "") !== label || box.textContent.trim()) return false;
  box.focus();
  window.getSelection().selectAllChildren(box);
  window.getSelection().collapseToEnd();
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", words);
  box.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  return true;
}

// The Messages tab asks for a text to be put in its box, where Scott presses Send himself.
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "BENTO_TYPE_MESSAGES" || !sender.tab) return undefined;
  within(INJECT_TIMEOUT_MS, false, (done) => {
    chrome.scripting.executeScript({ target: { tabId: sender.tab.id }, world: "MAIN", injectImmediately: true,
      func: pasteIntoMessagesBox, args: [message.words, message.conversation || "", message.label || ""] },
    (frames) => done(!chrome.runtime.lastError && !!frames && !!frames[0] && frames[0].result === true));
  }).then(sendResponse);
  return true;
});

// Bring the Google Messages tab he already has to the front, for him to look at or press Send in.
function bringForward(tabId) {
  chrome.tabs.update(tabId, { active: true }, (tab) => {
    if (!chrome.runtime.lastError && tab) chrome.windows.update(tab.windowId, { focused: true });
  });
}

// The CDP version Bento speaks when it attaches to click Send (a2877).
const MESSAGES_DEBUGGER_PROTOCOL = "1.3";

// chrome.debugger, promisified: attach rejects on refusal (DevTools already open, policy, another client), detach
// never rejects (a best-effort cleanup that must run on every path), and a command rejects on a protocol error.
function attachDebugger(target) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach(target, MESSAGES_DEBUGGER_PROTOCOL, () => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message || "debugger attach failed")); else resolve();
    });
  });
}
function detachDebugger(target) {
  return new Promise((resolve) => {
    chrome.debugger.detach(target, () => { void chrome.runtime.lastError; resolve(); });
  });
}
function debuggerCommand(target, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(target, method, params, (result) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message || (method + " failed"))); else resolve(result);
    });
  });
}

// Click the Google Messages Send button with a TRUSTED pointer -- the one thing the page takes only from a real
// one (a2819/a2877). chrome.debugger attaches to the tab Scott already has open for this click alone, and detaches
// at once on every path (#46: the tab is never opened, reloaded or focused). Resolves {pressed:true}, or
// {pressed:false, why} when the click couldn't be delivered -- the tab's own awaitPress still reports what became
// of the text (sent / maybe_sent), and the caller falls back to Scott's own press.
async function clickSendInMessages(tabId, point) {
  if (!point || typeof point.x !== "number" || typeof point.y !== "number") {
    return { pressed: false, why: "Bento couldn't find the Send button in Google Messages" };
  }
  const target = { tabId };
  try {
    await attachDebugger(target);
  } catch (err) {
    return { pressed: false, why: "Bento couldn't reach Google Messages to press Send (" + err.message + ")" };
  }
  try {
    const at = { x: point.x, y: point.y, button: "left" };
    await debuggerCommand(target, "Input.dispatchMouseEvent", Object.assign({ type: "mouseMoved", buttons: 0 }, at));
    await debuggerCommand(target, "Input.dispatchMouseEvent", Object.assign({ type: "mousePressed", buttons: 1, clickCount: 1 }, at));
    await debuggerCommand(target, "Input.dispatchMouseEvent", Object.assign({ type: "mouseReleased", buttons: 0, clickCount: 1 }, at));
    return { pressed: true };
  } catch (err) {
    return { pressed: false, why: "Google Messages didn't take the Send click (" + err.message + ")" };
  } finally {
    await detachDebugger(target); // detach at once, whether the click landed or threw
  }
}

// Chrome draws nothing in a hidden or covered tab, and Google Messages' list then loads no older conversations. Taking
// a picture of the page makes Chrome draw it, so one is taken every second, and thrown away, while the tab looks for a
// conversation (a2911). Nothing is opened, reloaded or brought forward (#46). tabId -> {off, over} for the one running.
const messagesDrawing = new Map();
const MESSAGES_DRAW_EVERY_MS = 1000;
const MESSAGES_DRAW_MAX_MS = 40 * 1000; // past the tab's own hunt: then it has gone quiet, and the debugger comes off

// Resolves whether the tab is being drawn now.
async function startDrawingMessages(tabId) {
  if (messagesDrawing.has(tabId)) return true;
  const target = { tabId };
  const run = { off: false, over: null };
  messagesDrawing.set(tabId, run);
  const picture = () => debuggerCommand(target, "Page.captureScreenshot",
    { format: "jpeg", quality: 1, clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } });
  try {
    await attachDebugger(target);
  } catch (err) {
    console.warn("Bento: couldn't have the Google Messages tab drawn", err.message);
    messagesDrawing.delete(tabId);
    return false;
  }
  const until = Date.now() + MESSAGES_DRAW_MAX_MS;
  run.over = (async () => {
    try {
      while (!run.off && Date.now() < until) {
        await within(MESSAGES_DRAW_EVERY_MS * 3, null, (done) => { picture().then(done, () => { run.off = true; done(); }); });
        if (!run.off) await new Promise((resolve) => setTimeout(resolve, MESSAGES_DRAW_EVERY_MS));
      }
    } finally {
      await detachDebugger(target);
      messagesDrawing.delete(tabId);
    }
  })();
  return true;
}

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "BENTO_DRAW_MESSAGES" || !sender.tab) return undefined;
  const { id } = sender.tab;
  if (message.on) {
    startDrawingMessages(id).then(sendResponse);
    return true;
  }
  const run = messagesDrawing.get(id);
  const lasted = !!run && !run.off; // false when it stopped by itself: what the tab didn't find may be there after all
  if (run) run.off = true;
  Promise.resolve(run && run.over).then(() => sendResponse(lasted)); // answered once the debugger is off the tab
  return true;
});

// Have the open Google Messages tab put a text in the right conversation's box, then press Send ourselves with a
// trusted debugger click (a2877): no human, no focus stolen, no tab opened or reloaded (#46). Returns null once the
// words are in and the click is sent -- the tab reports what became of it later (below), via awaitPress. If Bento
// can't click it (DevTools open, attach refused), the tab is brought forward so Scott can press it himself, and the
// same awaitPress reports the outcome -- so there is never a double report. A non-null return is a prepare failure,
// before awaitPress ever started. Longer than the tab's own worst case, so a timeout means the tab died on the way.
const MESSAGES_PREPARE_TIMEOUT_MS = 4 * 60 * 1000;
async function prepareMessagesDraft(draft) {
  const { id: tabId, why } = await findMessagesTab({ wake: true });
  if (why) return { ok: false, error: "Google Messages " + MESSAGES_TAB_TROUBLE[why] + "; not sent" };
  // The words may be in the box by then, with the Send button's point to click.
  const unsure = { ok: false, maybe_sent: true, error: "no answer from Google Messages; check it before trying again" };
  const reply = await within(MESSAGES_PREPARE_TIMEOUT_MS, unsure, (done) => {
    chrome.tabs.sendMessage(tabId, { type: "BENTO_PREPARE_MESSAGES", draft: draft }, (answer) => {
      done(chrome.runtime.lastError || !answer ? unsure : answer);
    });
  });
  if (!reply.ok) return reply;
  const clicked = await clickSendInMessages(tabId, reply.send);
  if (!clicked.pressed) {
    console.warn("Bento: couldn't click Send in Google Messages, leaving it for Scott", clicked.why);
    bringForward(tabId); // can't press it ourselves: show him the tab he has, with the text ready
  }
  return null;
}

// What became of a text once it was waiting for his press.
chrome.runtime.onMessage.addListener(function (message, sender) {
  if (!message || message.type !== "BENTO_TEXT_OUTCOME" || !sender.tab) return undefined;
  // The tab echoes the draft's turn alongside its id (it kept it from the prepare); pass it on.
  reportActionResults(stampTurns(
    [{ id: message.id, ok: message.ok === true, retry: false, error: message.error, maybe_sent: maybeSent(message) }],
    [{ id: message.id, turn: message.turn }]
  ), SENDS_REPORT_PATH);
  return undefined;
});

// Scott pressed "Open in Google Messages" in Bento: bring the tab he already has forward, on that conversation.
// Never a new tab (#46), so when there is none he is told so.
chrome.runtime.onMessage.addListener(function (message) {
  if (!message || message.type !== "BENTO_OPEN_MESSAGES") return undefined;
  findMessagesTab({ wake: true }).then(({ id, why }) => {
    if (why) {
      notify("Bento", "Google Messages " + MESSAGES_TAB_TROUBLE[why]);
      return;
    }
    bringForward(id);
    chrome.tabs.sendMessage(id, { type: "BENTO_SHOW_MESSAGES", conversation: message.conversation }, (shown) => {
      if (chrome.runtime.lastError || shown !== true) {
        notify("Bento", "Couldn't open that conversation: " + (shown || "no answer from Google Messages"));
      }
    });
  });
  return undefined;
});

// ---- LinkedIn -------------------------------------------------------------------------------------------
// Everything Bento does on LinkedIn goes through a messaging tab Scott has open; none is ever opened. A job is handed
// to one tab only: if that one falls silent, no other gets it, since a message may already have gone. The tab is
// taken to the conversation, linkedin-actions.js does the job there, and the tab goes back.
const LINKEDIN_THREADS = "https://www.linkedin.com/messaging/thread/";
const LINKEDIN_NEW = LINKEDIN_THREADS + "new/"; // its New message form
const LINKEDIN_WRITE_TO = "https://www.linkedin.com/messaging/compose/"; // the same form, addressed by its query
const LINKEDIN_LOAD_TIMEOUT_MS = 30 * 1000;
const LINKEDIN_YIELD_MS = 20 * 1000; // how long the history walk may take to give the tab up
const LINKEDIN_VISIT_MS = 3 * 60 * 1000; // how long a visit to an archived conversation may take before it is told to stop
const LINKEDIN_JOB_TIMEOUT_MS = 90 * 1000; // past linkedin-actions.js's own worst case: then the tab has died

// LinkedIn's New message form addressed to these people, by profile id: one, or several for a group (a2937).
// linkedin-actions.js checks for this same query before it types.
function linkedinFormFor(people) {
  return LINKEDIN_WRITE_TO + (people.length === 1 ? "?recipient=" + encodeURIComponent(people[0])
    : "?recipients=" + encodeURIComponent("List(" + people.map((id) => "urn:li:fsd_profile:" + id).join(",") + ")"));
}

// Every LinkedIn tab whose script answers in time, as {tab, look: {open, busy, walking, front}}. One that doesn't
// (Chrome froze it, or it runs an old script) can't be given anything. Asking changes nothing in the tab.
async function lookAtLinkedinTabs() {
  const tabs = (await chrome.tabs.query({ url: LINKEDIN_MATCH })).filter((t) => !t.discarded);
  const looked = await Promise.all(tabs.map((tab) =>
    messageTab(tab.id, { type: "BENTO_LI_LOOK" }, PING_TIMEOUT_MS).then(({ resp }) => ({ tab, look: resp }))));
  return looked.filter((t) => t.look);
}

// Have one LinkedIn tab, and only one, go on collecting history: a free one, best not the tab on his screen. While
// one is still at it nothing starts. The tabs themselves say so, so nothing goes stale when one is closed or Chrome
// stops this worker. One pick at a time: a second poke must not ask before the first has told its tab.
let linkedinPicking = false;
async function startLinkedinWalk() {
  if (linkedinPicking || linkedinVisiting) return;
  linkedinPicking = true;
  try {
    const tabs = await lookAtLinkedinTabs();
    if (tabs.some((t) => t.look.walking)) return;
    const free = tabs.filter((t) => t.look.open && !t.look.busy && !t.look.front).sort((a, b) => !!a.tab.active - !!b.tab.active);
    for (const { tab } of free) {
      const { resp } = await messageTab(tab.id, { type: "BENTO_LI_WALK", before: Date.now() + PING_TIMEOUT_MS }, PING_TIMEOUT_MS);
      if (!resp || resp.started) return; // no answer: it may have started
    }
  } finally {
    linkedinPicking = false;
  }
}

// The LinkedIn tab to do a job in, or null: a free one with the conversation open, another free one, best not the tab
// on his screen, then one walking through history, which is asked to give way, and only then one he is using.
async function findLinkedinTab(cid) {
  const rank = ({ tab, look }) => (look.walking ? 3 : look.busy ? 4 : look.open === cid ? 0 : tab.active ? 2 : 1);
  const [best] = (await lookAtLinkedinTabs()).sort((a, b) => rank(a) - rank(b));
  if (best && cid && best.look.walking) await messageTab(best.tab.id, { type: "BENTO_LI_LOOK", wanted: true }, PING_TIMEOUT_MS);
  return best || null;
}

// Do one job, {draft}, {action} or {people}, in the LinkedIn tab, one at a time. Resolves {ok, retry, error}.
let linkedinTurn = Promise.resolve();
let linkedinWaiting = 0; // jobs that haven't had their turn: a visit to an archived conversation gives way to them
function onLinkedinTab(job) {
  linkedinWaiting++;
  const turn = linkedinTurn.then(() => {
    linkedinWaiting--;
    return driveLinkedinTab(job);
  }).catch((err) => {
    console.warn("Bento: LinkedIn job failed", err);
    return maybeOnLinkedin(job, "the LinkedIn tab stopped responding");
  });
  linkedinTurn = turn;
  return turn;
}

// The answer when nobody knows what became of a job: a message may have gone out, so it is never sent again by itself.
function maybeOnLinkedin(job, why) {
  const answer = { ok: false, retry: false, error: why + "; check LinkedIn before trying again" };
  return job.draft ? { ...answer, maybe_sent: true } : answer;
}

async function driveLinkedinTab(job) {
  const cid = String((job.draft || job.action || {}).thread_id || "").replace(/^linkedin:/, "");
  const picked = job.draft ? /^new:([\w-]+(?:,[\w-]+)*)$/.exec(cid) : null; // whom Scott picked for a new message
  const form = job.people ? LINKEDIN_NEW : picked ? linkedinFormFor(picked[1].split(",")) : "";
  const patience = Date.now() + LINKEDIN_YIELD_MS;
  let found = await findLinkedinTab(cid);
  while (found && found.look.busy && Date.now() < patience) {
    await sleep(1000);
    found = await findLinkedinTab(cid);
  }
  if (!found) return { ok: false, retry: true, error: "LinkedIn messaging isn't open in Chrome" };
  if (!form && !/^[\w=+-]+$/.test(cid)) return { ok: false, retry: false, error: "there is no LinkedIn conversation to do that in" };
  if (found.look.busy) return { ok: false, retry: true, error: found.look.busy };
  const tabId = found.tab.id;
  // Reload when the tab is elsewhere, or when it is AT the conversation's address but the page can't actually show
  // it (found.look.shown === false): a conversation begun after the tab loaded sits at its address with nothing of
  // it fetched, so without a reload the page never observes it and the job is held forever (a3040). An older content
  // script that doesn't report shown leaves it undefined, so only an explicit false forces the extra reload.
  const moved = !!form || found.look.open !== cid || (!form && found.look.shown === false);
  if (moved) await openLinkedinPage(tabId, form || LINKEDIN_THREADS + cid + "/");
  if (job.draft) typedDrafts.delete(job.draft.id);
  const { resp, lost } = await messageTab(tabId, { type: "BENTO_LI_RUN", job: job }, LINKEDIN_JOB_TIMEOUT_MS);
  // A page load ends the script and loses the answer. An action is tried again, since it first looks whether it is
  // already so. A message is only when the script is known to be gone and never came to typing it: a script that is
  // merely slow could still send, and one that typed may have sent.
  const again = !job.draft || (lost && !typedDrafts.has(job.draft.id));
  const answer = resp || (again ? { ok: false, retry: true, error: "waiting for the LinkedIn tab to load" }
    : maybeOnLinkedin(job, "no answer from the LinkedIn tab"));
  // Never report a hold or failure with no words: the server would surface an empty reason and nobody could tell
  // why the action is stuck (a2888). Any non-success answer that came back without one gets a plain reason.
  if (!answer.ok && !answer.error) {
    answer.error = answer.retry ? "waiting for the LinkedIn conversation to be ready" : "LinkedIn didn't say what happened; check LinkedIn";
  }
  workerDiag("linkedin-job", { kind_send: job.draft ? 1 : 0, moved: moved ? 1 : 0, ok: answer.ok ? 1 : 0, retry: answer.retry ? 1 : 0 });
  // Back to where it was, unless Scott has used it meanwhile. (Archiving moves it on by itself.)
  // A new message leaves the tab on the conversation it started.
  if (moved && !answer.touched && (job.action || form || (await tabUrl(tabId)).indexOf(cid) >= 0)) await navigateTab(tabId, found.tab.url, LINKEDIN_LOAD_TIMEOUT_MS);
  return answer;
}

// Load a messaging page in a LinkedIn tab and wait for the script there to answer.
async function openLinkedinPage(tabId, url) {
  const loaded = await navigateTab(tabId, url, LINKEDIN_LOAD_TIMEOUT_MS);
  const until = Date.now() + PING_TIMEOUT_MS * 4;
  while (loaded && Date.now() < until && !(await messageTab(tabId, { type: "BENTO_LI_LOOK" }, PING_TIMEOUT_MS)).resp) await sleep(500);
}

// The history walk in a tab asks for an archived conversation, which the list has no row to open. Take the tab to it,
// have its history collected, and bring the tab back: unless he has come to it meanwhile, or the conversation it was on
// has a new message, which opening it would mark as read. It takes a turn like a job, so the two never pull the tab
// different ways.
let linkedinVisiting = false;
chrome.runtime.onMessage.addListener(function (message, sender) {
  if (!message || message.type !== "BENTO_LI_VISIT" || !sender.tab || linkedinVisiting) return undefined;
  const cid = message.cid;
  if (!/^[\w=+-]+$/.test(cid)) return undefined;
  const tabId = sender.tab.id;
  const look = async (more) => (await messageTab(tabId, { type: "BENTO_LI_LOOK", ...more }, PING_TIMEOUT_MS)).resp;
  linkedinVisiting = true;
  linkedinTurn = linkedinTurn.then(async () => {
    const before = await look();
    if (!before || before.busy || before.front || linkedinWaiting) return;
    const home = await tabUrl(tabId);
    await openLinkedinPage(tabId, LINKEDIN_THREADS + cid + "/");
    await messageTab(tabId, { type: "BENTO_LI_WALK", cid: cid, before: Date.now() + PING_TIMEOUT_MS }, PING_TIMEOUT_MS);
    const late = Date.now() + LINKEDIN_VISIT_MS;
    let now = await look();
    while (now && now.walking && Date.now() < late + LINKEDIN_YIELD_MS) {
      await sleep(1000);
      now = await look({ wanted: linkedinWaiting > 0 || Date.now() > late });
    }
    now = await look({ about: before.open });
    const his = now ? now.touched || now.front || now.unread : (await tabUrl(tabId)).indexOf(cid) < 0;
    if (!his) await navigateTab(tabId, home, LINKEDIN_LOAD_TIMEOUT_MS);
  }).catch((err) => {
    console.warn("Bento: LinkedIn history visit failed", err);
  }).then(() => { linkedinVisiting = false; });
  return undefined;
});

// Take a tab back to the conversation it was on before a search opened others and left it ``at`` the last. In turn
// with the jobs, so it never pulls the tab from under one, and not when he has gone elsewhere in it, is using it, or
// that conversation has a new message, which opening it would mark as read.
function bringLinkedinHome(tabId, home, at) {
  linkedinTurn = linkedinTurn.then(async () => {
    const { resp } = await messageTab(tabId, { type: "BENTO_LI_LOOK", about: home }, PING_TIMEOUT_MS);
    if (!resp || resp.busy || resp.unread || resp.open !== at || !/^[\w=+-]+$/.test(home)) return;
    await openLinkedinPage(tabId, LINKEDIN_THREADS + home + "/");
  }).catch((err) => {
    console.warn("Bento: LinkedIn tab not taken back", err && err.name);
  });
}

// Look up the names Scott typed for a new message, and hand Bento who LinkedIn or Slack found. He is waiting for the answer, so
// a search that can't be done now is answered with the reason, never held. Names go only to Bento and are never logged.
async function drainPeople() {
  return oneAtATime(drainPeopleOnce);
}

async function drainPeopleOnce() {
  let searches = [];
  try {
    const res = await bentoFetch(PEOPLE_PENDING_PATH);
    if (res.ok) searches = (await res.json()).searches || [];
  } catch (err) {
    return; // Bento is down; the next poke or alarm asks again
  }
  for (const { account, name } of searches) {
    // Bento only hands out a search for an account that can do it: LinkedIn's, or a Slack workspace's.
    const r = account === LINKEDIN_ACCOUNT ? await onLinkedinTab({ people: name })
      : await askSlack(account, { type: "BENTO_SLACK_PEOPLE", name: name });
    await postBestEffort(PEOPLE_REPORT_PATH, { account: account, name: name, people: r.people || [], error: r.ok ? "" : r.error });
  }
}

// With no LinkedIn tab open nothing is fetched, so the actions stay queued in Bento until there is one.
async function drainLinkedinActions() {
  if (!(await findLinkedinTab())) return;
  const res = await bentoFetch(ACTIONS_PENDING_PATH + "?account=" + encodeURIComponent(LINKEDIN_ACCOUNT));
  if (!res.ok) return;
  for (const action of (await res.json()).actions || []) {
    const r = await onLinkedinTab({ action: action });
    await reportActionResults(stampTurns([{ id: action.id, ok: r.ok, retry: !!r.retry, error: r.error || "" }], [action]));
  }
}

// Drain queued sends: Slack through the open Slack tab's composer, Gmail through the account's
// open Gmail tab. A Gmail account with no open tab is not asked for its sends, so they stay queued.
async function drainSends() {
  return oneAtATime(drainSendsOnce);
}

async function drainSendsOnce() {
  let accounts = [];
  try {
    const res = await bentoFetch(SENDS_PENDING_ACCOUNTS_PATH);
    if (!res.ok) return;
    const payload = await res.json();
    accounts = Array.isArray(payload.accounts) ? payload.accounts : [];
  } catch (err) {
    return;
  }
  if (!accounts.length) return;
  // A Gmail send that lands means the thread has a new (sent) message Bento hasn't ingested; until it
  // does, the thread sorts by its older messages and an action on it can miss the sent message (a2821).
  // Pull the inbox once after the drain so the sent message is ingested -- fixing ordering and
  // completing the thread's stored message set for the next action.
  let sweepAfterGmailSend = false;
  try {
    // Gmail accounts are addresses: each sends only through its own open tab.
    const gmailTabs = accounts.some(isAddressAccount) ? await tabsByAccount(BENTO_DRIVERS.gmail) : new Map();
    accounts = accounts.filter((account) => !isAddressAccount(account) || gmailTabs.has(account));
    for (const address of accounts) {
      let sends = [];
      try {
        const res = await bentoFetch(
          SENDS_PENDING_PATH + "?account=" + encodeURIComponent(address)
        );
        if (!res.ok) continue;
        sends = (await res.json()).sends || [];
      } catch (err) {
        continue;
      }
      if (!sends.length) continue;
      const results = [];
      for (const draft of sends) {
        let r;
        if (gmailTabs.has(address)) {
          r = await sendGmailInTab(gmailTabs.get(address), draft);
        } else if (address === MESSENGER_ACCOUNT) {
          // Route the send to a tab that can reach the conversation: one already showing it, else one whose
          // Chats grid holds its row, else any tab with a Chats grid. A tab parked on /archived/ or /requests/
          // has no Chats grid, so it is never chosen. A brand-new message (no cid) just needs a Chats grid.
          // No usable tab -> HOLD (retry), never send into the wrong view (a2795 M03, Prime live-QE).
          const cid = messengerCidOf(draft.thread_id);
          const mtabs = await probeMessengerTabs();
          const tabId = cid
            ? pickMessengerTab(mtabs, cid, true)
            : (mtabs.find((t) => t.hasGrid) || {}).tabId;
          if (tabId === undefined) {
            r = { ok: false, retry: true, error: "waiting for a Messenger tab on the Chats list" };
          } else {
            r = await sendMessengerDraft(tabId, draft);
          }
        } else if (address === LINKEDIN_ACCOUNT) {
          r = await onLinkedinTab({ draft: draft });
        } else if (draft.source === "slack") {
          r = await sendSlackDraft(draft);
        } else if (address === MESSAGES_ACCOUNT) {
          r = await prepareMessagesDraft(draft);
          if (!r) continue; // it is in the box, waiting for his press; the tab reports what becomes of it
        } else {
          // Route by the draft's own source, never by "not Gmail -> Slack": a Messages or Messenger
          // draft (or any account with no sender yet) must NOT fall through to the Slack composer,
          // whose workspace guard rejects it with a misleading "different Slack workspace" error.
          // Fail it explicitly instead -- a terminal failure (no retry), matching the greyed-out UI.
          r = { ok: false, retry: false, error: "sending isn't supported for this account yet" };
        }
        results.push({ id: draft.id, ok: r.ok, retry: !!r.retry, error: r.error, copy_gone: !!r.copy_gone,
          maybe_sent: maybeSent(r) });
      }
      if (gmailTabs.has(address) && results.some((r) => r.ok && !r.retry)) sweepAfterGmailSend = true;
      if (results.length) await reportActionResults(stampTurns(results, sends), SENDS_REPORT_PATH);
    }
  } catch (err) {
    console.warn("Bento: send drain failed", err);
  }
  // syncInboxes queues behind any read in progress (pendingFullSweep), so this is safe after the drain.
  if (sweepAfterGmailSend) syncInboxes(true);
}

// Write or discard the queued Gmail copies of Bento's drafts, each in its account's open tab, reporting each
// one as it finishes. The first answer from Gmail that isn't understood ends the round.
async function drainGmailDrafts() {
  if (savingGmailDrafts) return;
  savingGmailDrafts = true;
  try {
    const list = async (path, key) => {
      const res = await bentoFetchNoted(path);
      return res.ok ? (await res.json())[key] || [] : [];
    };
    const accounts = await list(GMAIL_DRAFTS_ACCOUNTS_PATH, "accounts");
    const tabs = accounts.length ? await tabsByAccount(BENTO_DRIVERS.gmail) : new Map();
    const drafts = [];
    for (const account of accounts.filter((a) => tabs.has(a))) {
      drafts.push(...await list(GMAIL_DRAFTS_PENDING_PATH + "?account=" + encodeURIComponent(account), "drafts"));
    }
    for (const draft of drafts) {
      const r = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({}), GMAIL_DRAFT_TIMEOUT_MS);
        chrome.tabs.sendMessage(tabs.get(draft.account), { type: "BENTO_SYNC_GMAIL_DRAFT", draft: draft }, (resp) => {
          clearTimeout(timer);
          resolve(!chrome.runtime.lastError && resp ? resp : {});
        });
      });
      if (!r.outcome) continue; // no answer, or not yet: it stays queued
      await bentoFetchNoted(GMAIL_DRAFTS_REPORT_PATH, { // if refused, the copy stays queued for the next round
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: draft.id, turn: draft.turn, outcome: r.outcome, stamp_ms: draft.stamp_ms,
          error: r.error || "" })
      });
      if (r.outcome === "failed") break;
    }
  } catch (err) {
    console.warn("Bento: Gmail draft copies failed", err);
  } finally {
    savingGmailDrafts = false;
  }
}

function notify(title, message) {
  chrome.notifications.create({
    type: "basic",
    iconUrl: "icons/icon-128.png",
    title: title,
    message: message || ""
  });
}

function showBadge(badgeText, color) {
  chrome.action.setBadgeBackgroundColor({ color: color });
  chrome.action.setBadgeText({ text: badgeText });
}

// Poke every open Gmail/Slack tab to scrape and send now. Used by the manual
// toolbar action and the periodic alarm. (The phone-refresh wake no longer goes
// through here: each content script holds its own long-poll and scrapes itself.)
function requestScrape(manual) {
  if (!manual) startLinkedinWalk();
  chrome.tabs.query({ url: Object.values(BENTO_DRIVERS).map((driver) => driver.match) }, function (tabs) {
    for (let i = 0; i < tabs.length; i++) {
      const tab = tabs[i];
      const driver = bentoDriverForUrl(tab.url);
      const files = (driver || BENTO_DRIVERS.gmail).scripts;
      chrome.tabs.sendMessage(
        tab.id,
        { type: "BENTO_SCRAPE_NOW", manual: manual },
        function () {
          if (!chrome.runtime.lastError) return;
          // No receiver yet (tab predates the extension, or is mid-load):
          // inject the scripts and poke once more.
          chrome.scripting.executeScript(
            { target: { tabId: tab.id }, files: files },
            function () {
              if (chrome.runtime.lastError) return;
              chrome.tabs.sendMessage(
                tab.id,
                { type: "BENTO_SCRAPE_NOW", manual: manual },
                function () {
                  void chrome.runtime.lastError;
                }
              );
            }
          );
        }
      );
    }
  });
}

// Fetch the contents of the files Bento asked for (``wanted``, their ids) out of a batch it has just stored, and hand
// them over. Slack's only the worker can: files.slack.com lets no page read it, and takes the signed-in session's cookie.
// LinkedIn's the tab the batch came from fetches, being on the site they are on, and Messenger's that tab already holds,
// decrypted. Google Messages' are taken from the page as its own Download button hands them over (a2993). One at a time.
// The address comes from the site's own data and no other site is ever asked; the log has counts only.
let fileLine = Promise.resolve();
const fileTries = new Map(); // file id -> how often it has failed
function fetchFiles(source, rows, wanted, tabId) {
  const files = rows.flatMap((row) => (Array.isArray(row.files) ? row.files : []).map((f) => ({ ...f, message: row.source_message_id })))
    .filter((f) => wanted.includes(f.id) && f.url && (fileTries.get(f.id) || 0) < FILE_TRIES);
  if (!files.length) return fileLine;
  fileLine = fileLine.then(async () => {
    let stored = 0;
    const failed = [];
    for (const file of files) {
      try {
        const res = await bentoFetch(SLACK_FILES_PATH, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ source: source, message: file.message, id: file.id,
            data: await (source === "messages" ? messagesFileContents(tabId, file)
              : source in TAB_FILE_ASK ? tabFileContents(source, tabId, file) : slackFileContents(file)) }) });
        if (!res.ok || !(await res.json()).stored) throw new Error("Bento didn't keep it");
        stored += 1;
      } catch (err) {
        const tries = Math.max(fileTries.get(file.id) || 0, file.tries || 0) + (err.unpressed ? 0 : 1);
        fileTries.set(file.id, tries);
        if (tries < FILE_TRIES) failed.push({ id: file.id, message: file.message, url: file.url, mime: file.mime, tries: tries, source: source, tab: tabId });
        console.warn("Bento: a " + source + " file could not be fetched", err);
      }
    }
    workerDiag(source + "-files", { asked: files.length, stored: stored });
    if (source === "slack") return;
    // The tab sends a message once, so nothing else would ask for these again: they wait for the next alarm (a2926).
    const { [LOST_FILES_KEY]: lost = [] } = await chrome.storage.session.get(LOST_FILES_KEY);
    const waiting = lost.filter((l) => !files.some((f) => f.id === l.id)).concat(failed).slice(-LOST_FILES_MAX);
    if (lost.length || waiting.length) await chrome.storage.session.set({ [LOST_FILES_KEY]: waiting });
  }).catch((err) => console.warn("Bento: the files to try again were not kept", err));
  return fileLine;
}

// Runs in the Google Messages page's own world: press a file's Download button and take the file before the browser
// gets it. The page decrypts the file and posts it, {code, paramNames, values: [Blob, name]}, to a hidden frame that
// does the saving. That one message is kept back, so nothing is saved and no dialog shows. ``address`` is "<message
// id>#<the file's place on it>". Resolves {data} in base64, or {why}, ``unpressed`` when nothing was pressed, as when
// the message isn't on screen. Google greys the button out for a moment while a message is arriving, and a press then
// does nothing, so the button is waited for (a3022). A file that didn't come may still be on its way, so for a while it
// isn't asked for again, nor is another of its name, which couldn't be told from it. Every other file is.
async function takeMessagesFile(address, waitMs, maxBytes) {
  const [, id, place] = address.match(/^(.+)#(\d+)$/) || [];
  const idOf = (el) => el.getAttribute("msg-id") || el.getAttribute("data-e2e-message-id");
  const find = () => {
    const bubble = [...document.querySelectorAll("mws-message-wrapper")]
      .find((w) => (idOf(w) || idOf(w.querySelector("[data-e2e-message-id]") || w)) === id);
    const drawn = bubble && bubble.querySelectorAll("mws-file-download[data-e2e-file]")[place];
    return [drawn, drawn && drawn.querySelector("button.download-button")];
  };
  let [file, button] = find();
  for (let waited = 0; button && button.disabled && waited < waitMs / 4; waited += 250) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    [file, button] = find(); // the page may have drawn it again
  }
  if (!button) return { why: "not drawn", unpressed: true };
  if (button.disabled) return { why: "Google Messages wasn't ready to hand it over", unpressed: true };
  const name = file.querySelector(".filename").textContent.replace(/\s+/g, " ").trim();
  const missed = window.bentoFilesMissed = window.bentoFilesMissed || {}; // address -> the name of a file still awaited
  if (address in missed) return { why: "it didn't come when last asked for", unpressed: true };
  if (Object.values(missed).includes(name)) return { why: "another file of its name didn't come", unpressed: true };
  return new Promise((resolve) => {
    const post = MessagePort.prototype.postMessage;
    let pressedHimself = false; // his own download of another file is let through
    let late = false;
    let over = false; // a later file's hold may still pass messages on to this one
    const letGo = () => {
      over = true;
      delete missed[address];
      if (MessagePort.prototype.postMessage === hold) MessagePort.prototype.postMessage = post;
      window.removeEventListener("click", onClick, true);
      clearTimeout(timer);
    };
    const onClick = (e) => {
      if (!e.isTrusted) return;
      pressedHimself = true;
      if (late) letGo();
    };
    function hold(message) {
      if (over) return post.apply(this, arguments);
      const values = (message && Array.isArray(message.values) && message.values) || [];
      const blob = values.find((value) => value instanceof Blob);
      const named = values.some((value) => typeof value === "string" && value.replace(/\s+/g, " ").trim() === name);
      const others = Object.keys(missed).some((other) => other !== address); // this may be one of them, late
      if (!blob || ((pressedHimself || others) && !named)) return post.apply(this, arguments);
      letGo();
      if (blob.size > maxBytes) { resolve({ why: "too big" }); return undefined; }
      const reader = new FileReader();
      reader.onload = () => resolve({ data: String(reader.result).split(",")[1] || "" });
      reader.onerror = () => resolve({ why: "unreadable" });
      reader.readAsDataURL(blob);
      return undefined;
    }
    // One that comes later still is kept back too, for a while, or until he presses something himself.
    let timer = setTimeout(() => {
      late = true;
      missed[address] = name;
      resolve({ why: "the page handed over nothing" });
      timer = setTimeout(letGo, 6 * waitMs);
    }, waitMs);
    MessagePort.prototype.postMessage = hold;
    window.addEventListener("click", onClick, true);
    button.click();
  });
}

// One Google Messages file's contents in base64, out of the page in ``tabId``.
async function messagesFileContents(tabId, file) {
  const frames = await within(TAB_FILE_TIMEOUT_MS, null, (done) => {
    chrome.scripting.executeScript({ target: { tabId: tabId }, world: "MAIN", injectImmediately: true, func: takeMessagesFile,
      args: [file.url, MESSAGES_FILE_WAIT_MS, FILE_MAX_BYTES] }, (ran) => done(chrome.runtime.lastError ? null : ran));
  });
  const { data, why, unpressed } = (frames && frames[0] && frames[0].result) || { why: "no answer from the messages tab" };
  if (data) return data;
  throw Object.assign(new Error(why || "the file was empty"), { unpressed: !!unpressed });
}

// One LinkedIn or Messenger file's contents in base64, from the tab. A tab that closed or never answers doesn't hold up
// the rest.
function tabFileContents(source, tabId, file) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no answer from the " + source + " tab")), TAB_FILE_TIMEOUT_MS);
    chrome.tabs.sendMessage(tabId, { type: TAB_FILE_ASK[source], file: { url: file.url, mime: file.mime } }, (reply) => {
      clearTimeout(timer);
      const lost = chrome.runtime.lastError;
      if (reply && reply.data) resolve(reply.data);
      else reject(new Error((reply && reply.error) || (lost && lost.message) || "the file was empty"));
    });
  });
}

// One Slack file's contents in base64. Signed out, Slack answers with its sign-in page instead of the file.
async function slackFileContents(file) {
  if (new URL(file.url).origin !== "https://files.slack.com") throw new Error("not a Slack file");
  const res = await fetch(file.url, { credentials: "include", signal: AbortSignal.timeout(SLACK_FILE_TIMEOUT_MS) });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const page = /^text\/html/i.test(res.headers.get("content-type") || "") && !/^text\/html/i.test(file.mime || "");
  if (page || new URL(res.url).origin !== "https://files.slack.com") throw new Error("Slack answered with a page");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > FILE_MAX_BYTES) throw new Error("too big");
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

// A content script has scraped a batch: POST it to Bento.
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "BENTO_BATCH") return;
  // The tab hears back only once Bento has answered, so it can re-send a batch that was lost, and the Messages and
  // LinkedIn history walks mark as collected only what is stored.
  const payload = {
    account: message.account || "",
    account_name: message.account_name || "",
    account_url: message.account_url || "",
    source: message.source,
    messages: Array.isArray(message.messages) ? message.messages : [],
    labels: Array.isArray(message.labels) ? message.labels : [],
    view: typeof message.view === "string" ? message.view : ""
  };
  if (message.undownloaded) payload.undownloaded = message.undownloaded;
  // observed_at (when the scrape/walk STARTED, set by the content script) forwarded untouched; sent_at added
  // here at the POST (a2985). view is left exactly as the content script sent it -- the server compares the
  // current ingest view values, so they must not move here.
  Object.assign(payload, causalStamps(message.observed_at));
  bentoFetch(INGEST_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  })
    .then(function (res) {
      if (res.status !== HTTP_OK) {
        throw new Error("Bento returned HTTP " + res.status);
      }
      return res.json();
    })
    .then(function (result) {
      const stored =
        result && typeof result.stored === "number" ? result.stored : 0;
      const newRows =
        result && typeof result.new === "number" ? result.new : 0;
      // Quiet feedback for automatic syncs: flash the count on the badge.
      const wanted = (result && result.files_wanted) || [];
      const fetched = fetchFiles(payload.source, payload.messages, wanted, sender.tab && sender.tab.id);
      // The list lines whose read mark Bento set aside, as Scott's own isn't confirmed: the tab sends them again (a2985).
      const answer = { ok: true, stored: stored };
      if (result && Array.isArray(result.again) && result.again.length) answer.again = result.again;
      // Google Messages has a file only while its conversation is open, and the history walk moves on at this answer.
      if (payload.source === "messages" && wanted.length) {
        within(MESSAGES_FILE_HOLD_MS, undefined, (done) => fetched.then(done)).then(() => sendResponse(answer));
      } else {
        sendResponse(answer);
      }
      showBadge(String(stored), BADGE_OK_COLOR);
      setTimeout(function () {
        chrome.action.setBadgeText({ text: "" });
      }, BADGE_CLEAR_MS);
      if (message.manual) {
        notify("Bento sync", "Sent " + stored + " messages to Bento.");
      }
      // A scrape means a tab is live and a poke may have just queued actions or a send; drain
      // opportunistically (no-op when nothing is queued), so a web-side archive/star/send acts promptly.
      drainActions();
      drainSends();
      drainGmailDrafts();
      // New mail in an open Gmail tab -> a quick add-only inbox read so it shows in Bento's inbox at
      // once (membership is never taken from the tab's view itself). Gate on NEW messages, not stored:
      // a tab re-sends rows whose snippet or relative date changed, and those need no read.
      if (newRows > 0 && message.source === "gmail") {
        requestQuickSweep(NEW_MAIL_FLOOR_MS);
      }
    })
    .catch(function (err) {
      // Surface the outage: a persistent badge mark, plus a notification only
      // when the user asked for this sync. Not a silent swallow.
      sendResponse({ ok: false });
      showBadge("!", BADGE_ERR_COLOR);
      if (message.manual) {
        notify(
          "Bento isn't running on 127.0.0.1:8765",
          err && err.message ? err.message : String(err)
        );
      }
    });
  return true; // keeps the channel open for the late answer
});

// ik recovery: the content script runs in the ISOLATED world and cannot read the
// page's window.GLOBALS, where Gmail keeps the per-session ik. Run a MAIN-world
// injection in the SENDER's own tab and hand the value back. world:"MAIN" needs
// only the existing "scripting" permission plus the mail.google.com host
// permission (both already in the manifest). Async: we return true to keep the
// message channel open for the executeScript callback, and read lastError so a
// failed injection resolves to "" rather than throwing.
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "BENTO_GET_IK") return;
  const tabId = sender && sender.tab ? sender.tab.id : undefined;
  if (typeof tabId !== "number") {
    sendResponse({ ik: "" });
    return false;
  }
  chrome.scripting.executeScript(
    {
      target: { tabId: tabId },
      world: "MAIN",
      func: function () {
        try {
          return (window.GLOBALS && window.GLOBALS[9]) || "";
        } catch (e) {
          return "";
        }
      }
    },
    function (results) {
      if (chrome.runtime.lastError) {
        sendResponse({ ik: "" });
        return;
      }
      let ik = "";
      if (results && results[0] && typeof results[0].result === "string") {
        ik = results[0].result;
      }
      sendResponse({ ik: ik });
    }
  );
  return true;
});

// Privacy-safe id-recovery diagnostic from a content script: POST it to Bento the
// same way batches are POSTed. Best-effort — a failed diag never surfaces to the
// user and never throws.
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "BENTO_DIAG") return;
  try {
    bentoFetch(DIAG_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(message.diag || {})
    }).catch(function (err) {
      console.warn("Bento: diag POST failed", err);
    });
  } catch (e) {
    console.warn("Bento: diag dispatch failed", e);
    sendResponse({ ok: false });
    return false;
  }
  sendResponse({ ok: true });
  return false;
});

// Messenger backfill lease: only ONE Messenger tab may run the conversation-list backfill at a time, so
// several open tabs don't open the same chats in parallel (and a stale tab running old code, which never
// claims, can never hold or block it). The claimant tab is granted the lease; it stays its until the TTL
// lapses with no renewal (the tab closed or went idle), after which the next claimant takes over. Purely
// in-memory in the worker; counts-only, carries no conversation data.
let msgrBackfillLease = null; // { tabId, at }
const MSGR_BACKFILL_LEASE_MS = 10 * 60 * 1000;

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "BENTO_MSGR_BACKFILL_CLAIM") return undefined;
  const tabId = sender && sender.tab ? sender.tab.id : undefined;
  const now = Date.now();
  const heldByOther =
    msgrBackfillLease !== null &&
    msgrBackfillLease.tabId !== tabId &&
    now - msgrBackfillLease.at < MSGR_BACKFILL_LEASE_MS;
  if (heldByOther) {
    sendResponse({ granted: false });
  } else {
    msgrBackfillLease = { tabId: tabId, at: now };
    sendResponse({ granted: true });
  }
  return false;
});

// --- Keeping Bento's tabs awake ------------------------------------------------------------
// Chrome frees memory by dropping the page out of a tab that hasn't been looked at for a while. Bento reads and
// acts through those pages, so a platform whose tabs are all asleep brings nothing in until Scott clicks one (a2805).

// Which tabs to keep awake, how to ping them, and how many tries in a row to load a sleeping one again, all
// come from the driver table (drivers.js). Google Messages: none, a reload can break the phone pairing (#46).
// Gmail: one, since tabs loading by themselves once got the account locked.
const SLACK_LOADED_MS = 15 * 1000; // past slack-api.js's own settling time, and well inside a worker's idle life

// Whether a tab has no page in it: Chrome dropped it, or restored the tab after a restart and hasn't loaded it yet
// (that one reports itself as unloaded, not as discarded).
function isAsleep(tab) {
  return tab.discarded === true || tab.status === "unloaded";
}

// Tell Chrome never to discard one of Bento's driver tabs to free memory: set autoDiscardable:false the moment
// the tab is first seen -- already open at a worker start, or loaded later (its page reports BENTO_PAGE_READY) --
// so Gmail, Slack, Messenger, LinkedIn and Google Messages stay live and drive their own controls without Scott
// clicking them (a2976). This is the safe half of #46 for Google Messages: keeping the page from being dropped
// preserves the phone pairing -- it never reloads a live tab. A no-op for a non-driver tab, one Chrome won't
// name, or one already kept.
function keepDriverTabAwake(tab) {
  if (!tab || tab.id === undefined || tab.id === chrome.tabs.TAB_ID_NONE) return;
  if (!bentoDriverForUrl(tab.url || tab.pendingUrl || "")) return;
  if (tab.autoDiscardable === false) return;
  chrome.tabs.update(tab.id, { autoDiscardable: false }, () => { void chrome.runtime.lastError; });
}

// Bento's log keeps numbers and field names but only the length of a text, so the platform goes in a field name.
function tabDiag(platform, counts) {
  workerDiag("tab-awake", Object.assign({ ["tabs_" + platform]: 1 }, counts));
}

// Load a tab again where it is, never in front, if it is still ``stopped`` when looked at just before: Scott may have
// just clicked it. Resolves whether it was.
async function reloadStopped(platform, id, stopped) {
  if (!(await stopped(await chrome.tabs.get(id)))) return false;
  await chrome.tabs.reload(id);
  await chrome.tabs.update(id, { autoDiscardable: false });
  if (platform === "slack") readSlackOnceLoaded();
  return true;
}

// Whether a tab is frozen (its page is there, but Chrome runs nothing in it), and not one Scott is looking at.
async function isFrozenUnseen(tab) {
  return tab.frozen === true && !(tab.active && (await chrome.windows.get(tab.windowId)).focused);
}

// Look after one platform's tabs, once an alarm; Gmail's by account, which a sleeping tab shows only in its address.
// One that is awake is kept so, the one Bento uses (each costs memory). Chrome forgets that when it restarts.
// When all are asleep, one is loaded again, up to so many tries in a row: it has no page, so nothing typed is lost.
// When all that are awake are frozen and the kept one doesn't answer, nothing gets through. Slack saves what is typed as
// a draft, so its tab is loaded again too, once no job is using it; the others are only logged, as words could be lost.
// Slack's trouble is logged at every alarm. ``wake`` is false when a page has only just loaded: no reason to load another.
async function tendTabs(platform, wake) {
  const driver = BENTO_DRIVERS[platform];
  const { match, ping, wake: policy } = driver;
  const allowed = policy.tries;
  const groups = new Map();
  for (const tab of await chrome.tabs.query({ url: match })) {
    const accountUrl = driver.accountUrlOf(tab.url || "");
    if (!groups.has(accountUrl)) groups.set(accountUrl, []);
    groups.get(accountUrl).push(tab);
  }
  for (const [accountUrl, tabs] of groups) {
    const key = "bentoWakeTries_" + platform + accountUrl;
    const duplicates = Math.max(0, tabs.length - 1); // extra tabs on the same account, beyond the kept one
    try {
      const { [key]: tries = 0 } = await chrome.storage.session.get(key);
      const awake = tabs.filter((tab) => !isAsleep(tab));
      let tab_state;
      let resp = null; // the ping reply, when one was sent -- carries the account and the sign-in proxy
      if (!awake.length) {
        // Every tab on this account is discarded. Load one again (up to the policy's tries), unless this
        // pass isn't waking, or a driver that can't reload frozen has already spent them.
        if (wake && !(tries > allowed && !policy.reloadFrozen)) {
          await chrome.storage.session.set({ [key]: tries + 1 });
          const reloaded = tries < allowed && await reloadStopped(platform, tabs[0].id, isAsleep);
          tabDiag(platform, { asleep: tabs.length, reloaded: reloaded ? 1 : 0, tries_before: tries });
        }
        tab_state = "asleep";
      } else {
        const running = awake.filter((tab) => !tab.frozen);
        const usable = running.length ? running : awake;
        const kept = usable.find((tab) => tab.autoDiscardable === false);
        const { id } = kept || usable[0];
        if (policy.keepRunning) chrome.tabs.sendMessage(id, { type: "BENTO_KEEP_RUNNING" }, () => { void chrome.runtime.lastError; });
        if (!kept) {
          await chrome.tabs.update(id, { autoDiscardable: false });
          tabDiag(platform, { kept: 1, awake: awake.length, frozen: awake.length - running.length });
        }
        if (!running.length && !wake) {
          tab_state = "frozen"; // every awake tab is frozen and this pass isn't waking them
        } else {
          // Probe whenever the driver HAS a ping and the chosen tab is awake enough to answer -- the running
          // case too, so a healthy tab's sign-in/account is actually learned (its health row read "unknown"
          // before, because a running tab was never pinged). A source with no ping (Google Messages) stays
          // null. A running tab is still "awake" below even if this probe races and comes back empty.
          resp = ping ? (await messageTab(id, { type: ping }, PING_TIMEOUT_MS)).resp : null;
          if (running.length || !ping || resp) {
            if (tries) await chrome.storage.session.remove(key);
            // Healthy: a running tab, or a frozen one that still answered. A source with no ping
            // (Google Messages) reads as "frozen" when nothing runs -- the report shows that, where
            // the old log counted it healthy.
            tab_state = running.length || resp ? "awake" : "frozen";
          } else {
            let reloaded = false;
            if (policy.reloadFrozen) {
              await chrome.storage.session.set({ [key]: tries + 1 });
              reloaded = tries < allowed && await onSlackTab(() => reloadStopped(platform, id, isFrozenUnseen));
            }
            tabDiag(platform, { silent: 1, frozen: awake.length, reloaded: reloaded ? 1 : 0, tries_before: tries });
            tab_state = "silent";
          }
        }
      }
      // One health row per (driver, url_key) group (spec 003 S7): tab state, whether it answers, whether
      // the ping saw a session, and how many duplicate tabs share the account. Best-effort and
      // version-gated; its failure must never derail the sweep, and it carries no message content (P1/P2).
      // "other" when a tab at this account's URL is signed in as a DIFFERENT account (flagged by
      // tabsByAccount, which left it out of the drain); otherwise the driver's own yes/no/'' sign-in proxy.
      const signedIn = signedInOther(accountUrl) ? "other" : (driver.signedIn ? driver.signedIn(resp) : "");
      bentoPostBestEffort(SOURCES_HEALTH_PATH, {
        driver: platform, url_key: accountUrl, account: (resp && resp.account) || "",
        tab_state: tab_state, answering: tab_state === "awake",
        signed_in: signedIn, duplicates: duplicates,
      });
    } catch (err) {
      tabDiag(platform, { failed: 1, error: String(err) }); // a tab closed in the meantime, say
    }
  }
}

// A page that has just loaded says so. If it is the one to keep, it hears it now: Chrome can freeze a tab nobody is
// looking at within a minute, long before the next alarm. tendTabs also sets autoDiscardable:false on the tab it
// keeps, so a driver tab loaded after the worker started is kept from being discarded here (a2976).
chrome.runtime.onMessage.addListener(function (message, sender) {
  if (!message || message.type !== "BENTO_PAGE_READY" || !sender.tab) return undefined;
  const platform = Object.keys(BENTO_DRIVERS).find((name) => String(sender.tab.url).startsWith(BENTO_DRIVERS[name].match.slice(0, -1)));
  if (platform) tendTabs(platform, false);
  return undefined;
});

// A Slack page that has just loaded isn't read until the next alarm, up to five minutes on. Ask for the light read
// as soon as it can answer.
function readSlackOnceLoaded() {
  setTimeout(() => readSlackLightly(""), SLACK_LOADED_MS);
}

// --- Self-update ------------------------------------------------------------------------
// Scott loads the extension unpacked straight from the live worktree, so a new build is on disk
// without a reinstall. The extension checks the version the server is serving (/api/version) on
// its alarm and on each long-poll; when it differs from the running build, it reloads itself and
// reloads the open mail/Slack tabs so the new content scripts run. No more chrome://extensions.

const VERSION_PATH = "/api/version";
let reloadingSelf = false;

async function doSelfReload() {
  if (reloadingSelf) return;
  reloadingSelf = true;
  try {
    // Survive the reload: a flag in storage.local tells the fresh worker to reload the tabs.
    await chrome.storage.local.set({ bentoPendingTabReload: true });
  } catch (err) {
    // Even if the flag didn't persist, still reload the code.
  }
  chrome.runtime.reload();
}

// Backstop for when no content script is holding a long-poll: compare served vs running version.
async function checkServedVersion() {
  try {
    const res = await fetch(BENTO_URL + VERSION_PATH);
    if (!res.ok) return;
    const served = (await res.json()).version;
    const running = chrome.runtime.getManifest().version;
    if (served && running && served !== running) doSelfReload();
  } catch (err) {
    // Bento not reachable; try again next alarm.
  }
}

// A content script relays Scott's Bento Refresh (the long-poll returned sync:true): run a quick
// add-only inbox-truth pass so a Refresh reflects new inbox mail at once, not just re-scrapes.
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "BENTO_REFRESH") return;
  workerDiag("action-drain", { step: "refresh" });
  // The server's poke for a queued action arrives as this refresh, so mirror the queue here; the
  // scrape's own drain runs only when the tab had new rows to send.
  drainActions();
  drainSends();
  drainSearches(); // a search Scott submitted arrives as this same poke-driven refresh
  drainPeople();
  // and so does a message he opened that Bento has only a preview of
  fetchOpenedBodies().catch((err) => console.warn("Bento: fetching an opened message failed", err));
  drainGmailDrafts();
  requestQuickSweep(QUICK_SWEEP_FLOOR_MS);
  sendResponse({ ok: true });
  return false;
});

// A content script relays a server-queued sweep command (POST /api/sweep): run the full paged pass
// (inbox-truth + categories + labels, with removals) or the quick add-only pass. This is what lets
// "Resync now", the Connectors page, and a dev-seat curl trigger a sweep without a toolbar click.
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "BENTO_TRIGGER_SWEEP") return;
  if (message.full === false) {
    requestQuickSweep(QUICK_SWEEP_FLOOR_MS);
  } else {
    syncInboxes(true); // the full read; queues behind one in progress rather than dropping
  }
  sendResponse({ ok: true });
  return false;
});

// A Settings button parks a source control (Read now / Wake / Re-attach / Open tab / Close duplicates); the
// server returns it on the long-poll and a content script relays it here. Act on it and toast the outcome.
// The server already refuses a control the source forbids, but the open/reload guards are re-checked here too
// so a Google Messages tab is never opened (its one web session can evict Scott's pairing, #46).
const BENTO_SOURCE_LABELS = {
  gmail: "Gmail", slack: "Slack", messages: "Google Messages", messenger: "Messenger", linkedin: "LinkedIn",
};
function bentoSourceLabel(id) {
  if (BENTO_SOURCE_LABELS[id]) return BENTO_SOURCE_LABELS[id];
  return id ? id.charAt(0).toUpperCase() + id.slice(1) : "source";
}

async function performSourceControl(control) {
  control = control || {};
  const driver = BENTO_DRIVERS[control.driver];
  if (!driver) return;
  const label = bentoSourceLabel(control.driver);
  try {
    switch (control.action) {
      case "read_now": {
        // Poke this source's open tabs to scrape and send now, the same message the manual toolbar poke uses.
        const tabs = (await chrome.tabs.query({ url: driver.match })) || [];
        tabs.forEach((tab) => {
          if (isAsleep(tab)) return;
          chrome.tabs.sendMessage(tab.id, { type: "BENTO_SCRAPE_NOW", manual: true }, () => { void chrome.runtime.lastError; });
        });
        notify("Bento", "Reading " + label + " now…");
        break;
      }
      case "wake": {
        // The existing keep-awake pass with wake=true reloads a sleeping tab in place, honouring the policy.
        await tendTabs(control.driver, true);
        notify("Bento", "Waking the " + label + " tab…");
        break;
      }
      case "reattach": {
        // Put the driver's content scripts back into its open tabs; never reload (a Messages reload evicts #46).
        const tabs = (await chrome.tabs.query({ url: driver.match })) || [];
        tabs.forEach((tab) => {
          if (isAsleep(tab)) return;
          chrome.scripting.executeScript({ target: { tabId: tab.id }, files: driver.scripts }, () => { void chrome.runtime.lastError; });
        });
        notify("Bento", "Re-attached to the " + label + " tab.");
        break;
      }
      case "open_tab": {
        if (!driver.wake.openTab) { notify("Bento", label + " is never opened by Bento."); return; } // guards #46
        const tabs = (await chrome.tabs.query({ url: driver.match })) || [];
        const open = tabs.find((tab) => !isAsleep(tab));
        if (open) {
          bringForward(open.id);
          notify("Bento", "Brought the " + label + " tab forward.");
        } else {
          chrome.tabs.create({ url: control.url_key || driver.accountUrlOf(""), active: false });
          notify("Bento", "Opened " + label + ".");
        }
        break;
      }
      case "close_duplicates": {
        const tabs = (await chrome.tabs.query({ url: driver.match })) || [];
        if (tabs.length <= 1) { notify("Bento", "No extra " + label + " tabs to close."); return; }
        // Keep the tab Bento uses (the kept, awake one), then any awake one, else the first; close the rest.
        const keep = tabs.find((tab) => tab.autoDiscardable === false && !isAsleep(tab))
          || tabs.find((tab) => !isAsleep(tab)) || tabs[0];
        const extra = tabs.filter((tab) => tab.id !== keep.id);
        extra.forEach((tab) => chrome.tabs.remove(tab.id, () => { void chrome.runtime.lastError; }));
        notify("Bento", "Closed " + extra.length + " extra " + label + " tab" + (extra.length === 1 ? "" : "s") + ".");
        break;
      }
      default:
        break; // unknown action: ignore, no toast
    }
  } catch (err) {
    const verb = { read_now: "read it", wake: "wake it", reattach: "re-attach",
      open_tab: "open it", close_duplicates: "close the extras" }[control.action] || "do it";
    notify("Bento", "Couldn't " + verb + " — try again.");
  }
}

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "BENTO_SOURCE_CONTROL" || !message.control) return;
  performSourceControl(message.control); // fire-and-forget; don't hold the channel
  sendResponse({ ok: true });
  return false;
});

// The content script relays the server's reload signal (version changed, or Scott's button).
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "BENTO_RELOAD_EXTENSION") return;
  sendResponse({ ok: true });
  doSelfReload();
  return false;
});

// Loopback proxy for the content scripts' sync long-poll and its ack (common.js syncFetch). A content
// script on a public site can no longer reach 127.0.0.1 (Chrome's Local Network Access block); the worker
// can, so it fetches on the script's behalf and relays {status, body}. The path allow-list is the security
// boundary -- only the two sync endpoints on the loopback origin, never an open proxy to arbitrary URLs.
// The URL already carries the caller's ?v=; a 426 rides back as a status so the content script stops the
// poll itself (so NOT bentoFetch, which would badge-and-throw on 426 here). Returning true keeps the
// channel open -- and the in-flight fetch keeps the worker alive -- until sync/wait resolves.
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "BENTO_LOOPBACK" || typeof message.url !== "string") return;
  try {
    const u = new URL(message.url);
    if (u.origin !== BENTO_URL || LOOPBACK_ALLOWED_PATHS.indexOf(u.pathname) < 0) {
      sendResponse({ error: "loopback path not allowed: " + u.pathname });
      return false;
    }
  } catch (e) {
    sendResponse({ error: "loopback url invalid" });
    return false;
  }
  const method = message.method === "POST" ? "POST" : "GET";
  fetch(message.url, { method: method })
    .then(function (res) {
      return res.text().then(function (body) { sendResponse({ status: res.status, body: body }); });
    })
    .catch(function (err) {
      sendResponse({ error: err && err.message ? err.message : String(err) });
    });
  return true; // async reply; the pending fetch keeps the worker alive for the wait
});

// Worker-paced delay for a content script's background poll loop (see common.js bgTick). The worker is not
// subject to a background tab's intensive timer throttling, so it waits the asked-for ms on its OWN setTimeout
// and then replies -- the content script's loop thus runs at real speed while its tab is throttled (a2795 M22).
// Returning true keeps the message channel open (and the worker alive) until the reply; ms is clamped so a
// bad value can't pin the worker awake.
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "BENTO_BG_TICK") return;
  var ms = Math.max(0, Math.min(5000, Number(message.ms) || 0));
  setTimeout(function () {
    try { sendResponse({ ok: true }); } catch (e) { void e; } // the tab may have navigated away; harmless
  }, ms);
  return true; // async reply
});

// A content script hit a 426 (this copy is stale): badge it, and check the served version so the
// legit worktree copy upgrades itself. A truly stale separate install stays badged until removed.
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "BENTO_OUTDATED") return;
  showBadge("↑", BADGE_ERR_COLOR);
  checkServedVersion();
  sendResponse({ ok: true });
  return false;
});

// On every worker startup, close any leftover ?bentosweep tabs: a sweep tab is meant to be opened
// and closed within one sweep, so one surviving a worker restart is an orphan that would otherwise
// sit there (and keep a stale content script alive across a version change). Always runs.
chrome.tabs.query({ url: [GMAIL_MATCH, SLACK_MATCH] }, function (tabs) {
  (tabs || []).forEach(function (tab) {
    if (tab.url && tab.url.indexOf("bentosweep=1") >= 0) {
      chrome.tabs.remove(tab.id, function () { void chrome.runtime.lastError; });
    }
  });
});

// After a new build loads, replace the orphaned content scripts in open tabs. Mail, Slack, Messenger and
// LinkedIn tabs reload. Google Messages tabs never do (that can evict Scott's phone pairing, #46): the check at
// every worker start, below, puts their scripts back in place. Runs once per worker,
// on the self-reload flag or onInstalled "update" (which covers the chrome://extensions Reload button).
let tabsRefreshed = false;
function refreshOpenTabs() {
  if (tabsRefreshed) return;
  tabsRefreshed = true;
  const reloadable = Object.values(BENTO_DRIVERS).filter((driver) => driver.reloadOnUpdate).map((driver) => driver.match);
  chrome.tabs.query({ url: reloadable }, function (tabs) {
    (tabs || []).forEach(function (tab) {
      if (tab.url && tab.url.indexOf("bentosweep=1") >= 0) return; // don't revive a sweep tab
      chrome.tabs.reload(tab.id, function () { void chrome.runtime.lastError; });
    });
  });
  readSlackOnceLoaded(); // the alarm starts its five minutes over with the extension
}
chrome.storage.local.get("bentoPendingTabReload", function (items) {
  if (!items || !items.bentoPendingTabReload) return;
  chrome.storage.local.remove("bentoPendingTabReload");
  refreshOpenTabs();
});
chrome.runtime.onInstalled.addListener(function (details) {
  if (details && details.reason === "update") refreshOpenTabs();
});

// Keep every driver tab already open from being discarded (a2976); Chrome forgets autoDiscardable across a
// restart, so every worker start re-applies it. A tab opened or loaded later is caught as it first reports
// BENTO_PAGE_READY (the onMessage handler below), so Bento never depends on a tab-lifecycle permission it
// does not hold.
chrome.tabs.query({ url: Object.values(BENTO_DRIVERS).map((driver) => driver.match) }, (openTabs) => {
  if (!chrome.runtime.lastError) (openTabs || []).forEach(keepDriverTabAwake);
});

// Every worker start checks that the open Google Messages tab has a live script, and puts it back if not. After an
// extension reload that brings the tab back without reloading it, and a worker Chrome stopped halfway through is
// made good by the next one.
findMessagesTab();

// Trigger 2: periodic sweep. Every worker wake checks each alarm is still there, and makes it only if not: creating
// it again starts its wait over, so a worker woken more often than that would never see it fire (a2819).
[[ALARM_NAME, ALARM_PERIOD_MINUTES], [LOOK_ALARM_NAME, LOOK_PERIOD_MINUTES]].forEach(function ([name, minutes]) {
  chrome.alarms.get(name, function (alarm) {
    if (alarm && alarm.periodInMinutes === minutes) return;
    chrome.alarms.create(name, { periodInMinutes: minutes });
  });
});
chrome.alarms.onAlarm.addListener(function (alarm) {
  // The open Google Messages tab sends what is new in its list. It only reads what is drawn: the tab is never brought
  // forward, and no conversation is opened. A tab that doesn't answer is left to the five-minute sweep.
  if (alarm && alarm.name === LOOK_ALARM_NAME) {
    chrome.tabs.query({ url: MESSAGES_MATCH }, function (tabs) {
      // A discarded tab has no page to read and must never be reloaded here (#46); poking it only wakes a dead
      // shell. Skip it and leave it to the five-minute sweep, which wakes one safely (a2976, a2981).
      (tabs || []).filter(function (tab) { return !isAsleep(tab); }).forEach(function (tab) {
        chrome.tabs.sendMessage(tab.id, { type: "BENTO_LOOK_MESSAGES" }, function () { void chrome.runtime.lastError; });
      });
    });
  }
  if (alarm && alarm.name === ALARM_NAME) {
    checkServedVersion();
    refreshAccountsCache(); // keep the account cache (urls, enabled) current for URL-keyed tab matching
    Object.keys(BENTO_DRIVERS).forEach((platform) => tendTabs(platform, true)); // one awake tab per platform
    requestScrape(false);
    (async function () {   // 5-min add-only freshness pass
      const { bentoLastQuickSweep = 0, bentoLastSweep = 0 } = await chrome.storage.session.get([
        "bentoLastQuickSweep",
        "bentoLastSweep"
      ]);
      const now = Date.now();
      if (now - bentoLastQuickSweep < QUICK_SWEEP_MIN_INTERVAL_MS) return;
      if (now - bentoLastSweep < QUICK_SWEEP_MIN_INTERVAL_MS) return;
      syncInboxes(false);
    })();
    (async function () {   // 30-min full Gmail pass (with removals)
      const { bentoLastSweep = 0 } = await chrome.storage.session.get("bentoLastSweep");
      if (Date.now() - bentoLastSweep < SWEEP_MIN_INTERVAL_MS) return;
      syncInboxes(true);
    })();
    maybeSlackBackfillOnAlarm(); // 30-min Slack backfill, independent of the Gmail sweep guard
    drainActions();
    drainSends();
    drainSearches();            // catch a search whose poke-driven refresh was missed
    drainPeople();
    drainGmailDrafts();
    drainBodies();              // fill real source for messages we only hold a shell for
    (async function () {
      const { [LOST_FILES_KEY]: lost = [] } = await chrome.storage.session.get(LOST_FILES_KEY);
      const again = (source, files, tabId) =>
        fetchFiles(source, files.map((f) => ({ source_message_id: f.message, files: [f] })), files.map((f) => f.id), tabId);
      for (const file of lost.filter((f) => f.source === "messenger")) await again("messenger", [file], file.tab);
      const linkedin = lost.filter((f) => f.source === "linkedin");
      const found = linkedin.length ? await findLinkedinTab() : null;
      if (found) await again("linkedin", linkedin, found.tab.id);
      const texted = lost.filter((f) => f.source === "messages");
      const { id } = texted.length ? await findMessagesTab() : {};
      if (id !== undefined) await again("messages", texted, id);
    })().catch((err) => console.warn("Bento: retrying the files failed", err));
  }
});

// Optional manual "sync now": scrape the open tabs, mirror queued actions, send queued drafts, sweep.
chrome.action.onClicked.addListener(function () {
  requestScrape(true);
  drainActions();
  drainSends();
  drainGmailDrafts();
  drainBodies();
  syncInboxes(true);
});
