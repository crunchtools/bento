"use strict";

// The driver table (extension/chrome/drivers.js) is the one place the worker reads how each source's tab
// is matched, kept awake and reduced to an account. These tests pin the values that carry safety: Google
// Messages is never reloaded or opened; accountUrlOf never carries a conversation or thread id out of the
// browser (constitution P1, P2); and the table cannot drift from the manifest that actually loads the scripts.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { BENTO_DRIVERS, driverForUrl, driverIdForAccount } = require("../../extension/chrome/drivers.js");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, "../../extension/chrome/manifest.json"), "utf8"));

test("the table carries exactly the five sources, each with a match, scripts, account kind and wake policy", () => {
  assert.deepEqual(Object.keys(BENTO_DRIVERS).sort(), ["gmail", "linkedin", "messages", "messenger", "slack"]);
  for (const [id, driver] of Object.entries(BENTO_DRIVERS)) {
    assert.match(driver.match, /^https:\/\/\S+\/\*$/, id);
    assert.ok(Array.isArray(driver.scripts) && driver.scripts.length, id);
    assert.ok(["address", "url", "fixed"].includes(driver.account), id);
    assert.equal(typeof driver.accountUrlOf, "function", id);
    for (const flag of ["tries", "reloadFrozen", "reattachOnly", "keepRunning", "openTab"]) {
      assert.ok(flag in driver.wake, `${id} wake.${flag}`);
    }
    assert.equal(typeof driver.reloadOnUpdate, "boolean", id);
  }
});

test("a fixed-account driver names its one account; Gmail and Slack do not", () => {
  assert.equal(BENTO_DRIVERS.messages.fixedAccount, "messages");
  assert.equal(BENTO_DRIVERS.messenger.fixedAccount, "messenger");
  assert.equal(BENTO_DRIVERS.linkedin.fixedAccount, "linkedin");
  assert.equal(BENTO_DRIVERS.gmail.fixedAccount, null);
  assert.equal(BENTO_DRIVERS.slack.fixedAccount, null);
});

test("Google Messages is recovery-only: never woken, reloaded, kept, opened, or reloaded on update (#46)", () => {
  const m = BENTO_DRIVERS.messages;
  assert.equal(m.wake.tries, 0);
  assert.equal(m.wake.reattachOnly, true);
  assert.equal(m.wake.reloadFrozen, false);
  assert.equal(m.wake.keepRunning, false);
  assert.equal(m.wake.openTab, false);
  assert.equal(m.reloadOnUpdate, false);
  assert.equal(m.ping, null); // it has no harmless question to answer; a frozen one is reported, not probed
});

test("each driver maps its ping reply to a sign-in state; Messages reports nothing (a2850 S8)", () => {
  // Gmail's own path reads the session probe.
  assert.equal(BENTO_DRIVERS.gmail.signedIn({ session: true }), "yes");
  assert.equal(BENTO_DRIVERS.gmail.signedIn({ session: false }), "no");
  // Slack, Messenger and LinkedIn share the proxy: a boolean signedIn in the reply -> yes/no; absent or a
  // null probe -> "" (unknown); no reply at all -> "".
  for (const id of ["slack", "messenger", "linkedin"]) {
    assert.equal(BENTO_DRIVERS[id].signedIn({ signedIn: true }), "yes", id);
    assert.equal(BENTO_DRIVERS[id].signedIn({ signedIn: false }), "no", id);
    assert.equal(BENTO_DRIVERS[id].signedIn({ signedIn: null }), "", id);
    assert.equal(BENTO_DRIVERS[id].signedIn({}), "", id);
    assert.equal(BENTO_DRIVERS[id].signedIn(null), "", id);
  }
  // Messages has no ping, so no sign-in proxy: a frozen tab is reported, not probed (#46, S7).
  assert.equal(BENTO_DRIVERS.messages.signedIn, null);
});

test("only Slack reloads a frozen tab; every source but Messages is kept awake and reloaded on update", () => {
  assert.equal(BENTO_DRIVERS.slack.wake.reloadFrozen, true);
  for (const id of ["gmail", "messenger", "linkedin"]) {
    assert.equal(BENTO_DRIVERS[id].wake.reloadFrozen, false, id);
  }
  for (const id of ["gmail", "slack", "messenger", "linkedin"]) {
    assert.equal(BENTO_DRIVERS[id].wake.keepRunning, true, id);
    assert.equal(BENTO_DRIVERS[id].reloadOnUpdate, true, id);
    assert.equal(BENTO_DRIVERS[id].wake.openTab, true, id);
  }
});

test("Gmail wakes once (the account can lock); the chat sources try three times", () => {
  assert.equal(BENTO_DRIVERS.gmail.wake.tries, 1);
  for (const id of ["slack", "messenger", "linkedin"]) assert.equal(BENTO_DRIVERS[id].wake.tries, 3, id);
});

test("accountUrlOf carries no conversation or thread id out of the browser (P1, P2)", () => {
  // A Messages conversation and a LinkedIn thread reduce to the one messaging page, id gone.
  assert.equal(
    BENTO_DRIVERS.messages.accountUrlOf("https://messages.google.com/web/conversations/7"),
    "https://messages.google.com/web/"
  );
  assert.equal(
    BENTO_DRIVERS.linkedin.accountUrlOf("https://www.linkedin.com/messaging/thread/2-abc123=="),
    "https://www.linkedin.com/messaging/"
  );
  // Slack keeps only the workspace (/client/T…), never the channel or the message below it.
  assert.equal(
    BENTO_DRIVERS.slack.accountUrlOf("https://app.slack.com/client/T0A1B2C3/C9Z8Y7/p1700000000000100"),
    "https://app.slack.com/client/T0A1B2C3/"
  );
  // Gmail keeps the mailbox but drops the #view fragment that names the open thread.
  assert.equal(
    BENTO_DRIVERS.gmail.accountUrlOf("https://mail.google.com/mail/u/0/#inbox/FMfcgzAbcdef"),
    "https://mail.google.com/mail/u/0/"
  );
});

test("accountUrlOf keeps a Gmail mailbox and a popped-out window as separate accounts", () => {
  const url = BENTO_DRIVERS.gmail.accountUrlOf;
  assert.equal(url("https://mail.google.com/mail/u/1/#inbox"), "https://mail.google.com/mail/u/1/");
  assert.notEqual(url("https://mail.google.com/mail/u/0/#inbox"), url("https://mail.google.com/mail/u/1/#inbox"));
  assert.notEqual(
    url("https://mail.google.com/mail/u/0/#inbox"),
    url("https://mail.google.com/mail/u/0/d/AEoRXR/#inbox")
  );
  // A tab not on a /mail/u/N path (or no URL at all) reduces consistently, so such tabs group as one.
  assert.equal(url("https://mail.google.com/"), "");
  assert.equal(url(undefined), "");
});

test("the fixed chat sources reduce any URL to their own messaging page", () => {
  assert.equal(BENTO_DRIVERS.messages.accountUrlOf(""), "https://messages.google.com/web/");
  assert.equal(BENTO_DRIVERS.messenger.accountUrlOf("https://www.messenger.com/t/9988"), "https://www.messenger.com/");
  assert.equal(BENTO_DRIVERS.linkedin.accountUrlOf(""), "https://www.linkedin.com/messaging/");
});

test("every source that can reach a web history search declares the search message (a2848 S19, a2865 B9)", () => {
  // Gmail and Slack reach their own server search; the chat sources drive the site's own search UI in the open
  // tab (a2865). All route through the one BENTO_SEARCH message; the worker picks the tab by driver, no per-source
  // branch. A source with no web search at all would declare search null and the UI would say so from that alone.
  for (const id of ["gmail", "slack", "messages", "messenger", "linkedin"]) {
    assert.deepEqual(BENTO_DRIVERS[id].search, { message: "BENTO_SEARCH" }, id);
  }
});

test("driverIdForAccount resolves an account to its driver from the table (a2848 S19)", () => {
  assert.equal(driverIdForAccount("scott@example.com"), "gmail"); // an @ address -> the address driver
  assert.equal(driverIdForAccount("T0A1B2C3"), "slack"); // a workspace id -> the url driver
  assert.equal(driverIdForAccount("messages"), "messages"); // a fixed account by its name
  assert.equal(driverIdForAccount("messenger"), "messenger");
  assert.equal(driverIdForAccount("linkedin"), "linkedin");
});

test("driverForUrl maps a tab URL to its driver, and an unknown URL to null", () => {
  assert.equal(driverForUrl("https://mail.google.com/mail/u/0/#inbox"), BENTO_DRIVERS.gmail);
  assert.equal(driverForUrl("https://app.slack.com/client/T1/C2"), BENTO_DRIVERS.slack);
  assert.equal(driverForUrl("https://messages.google.com/web/"), BENTO_DRIVERS.messages);
  assert.equal(driverForUrl("https://www.messenger.com/t/5"), BENTO_DRIVERS.messenger);
  assert.equal(driverForUrl("https://www.linkedin.com/messaging/thread/1"), BENTO_DRIVERS.linkedin);
  assert.equal(driverForUrl("https://example.com/"), null);
  assert.equal(driverForUrl(undefined), null);
});

// The table and the manifest are two declarations of the same thing: the manifest actually loads the
// scripts into the tabs, the table tells the worker to re-inject exactly those. If they drift, a tab gets
// the wrong scripts put back. This pins every driver to the manifest entry that runs in the page world.
test("every driver's match and scripts equal its manifest content_script, and its host is permitted", () => {
  for (const [id, driver] of Object.entries(BENTO_DRIVERS)) {
    assert.ok(MANIFEST.host_permissions.includes(driver.match), `${id}: ${driver.match} not in host_permissions`);
    const isolated = (MANIFEST.content_scripts || []).filter(
      (cs) => (cs.matches || []).includes(driver.match) && cs.world !== "MAIN"
    );
    assert.equal(isolated.length, 1, `${id}: expected one isolated-world content_script for ${driver.match}`);
    assert.deepEqual(driver.scripts, isolated[0].js, id);
  }
});

// The MAIN-world page scripts (Gmail's sync bridge, LinkedIn's GraphQL observer) survive an extension
// update because the page's window is not reloaded, so the worker re-injects them in place (a2998). The
// table must name EXACTLY the manifest's MAIN-world entries for each host, or an update injects the wrong
// page script -- or misses one, leaving a tab on an orphaned copy until a manual reload.
test("every driver's pageScripts equal its manifest MAIN-world content_scripts (a2998)", () => {
  for (const [id, driver] of Object.entries(BENTO_DRIVERS)) {
    assert.ok(Array.isArray(driver.pageScripts), `${id}: pageScripts must be an array`);
    const main = (MANIFEST.content_scripts || [])
      .filter((cs) => (cs.matches || []).includes(driver.match) && cs.world === "MAIN")
      .flatMap((cs) => cs.js || []);
    assert.deepEqual(driver.pageScripts, main, id);
  }
  // Only Gmail and LinkedIn carry a MAIN-world page script today; the rest declare none.
  assert.deepEqual(BENTO_DRIVERS.gmail.pageScripts, ["gmail-sync.js"]);
  assert.deepEqual(BENTO_DRIVERS.linkedin.pageScripts, ["linkedin-graphql.js"]);
  for (const id of ["slack", "messages", "messenger"]) {
    assert.deepEqual(BENTO_DRIVERS[id].pageScripts, [], id);
  }
});
