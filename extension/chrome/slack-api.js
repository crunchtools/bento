// slack-api.js — Slack web-API backfill for Bento. Runs in the content-script world on app.slack.com,
// listed before slack-content.js. The DOM scrape only sees what Slack has rendered; this reaches the
// older DMs, group DMs and threads the client hasn't drawn, using YOUR OWN logged-in session.
//
// Security (enforced here in code, per the project principle):
//  - Your Slack token (xoxc), read from the web client's own localStorage, stays in this closure's
//    memory. It is NEVER sent to Bento, written to storage, or logged -- not even in a diag.
//  - Only the ALLOWED read methods and the five ALLOWED_WRITES below are callable; the wrapper refuses
//    anything else, so a bug can never post, delete, or touch message content. Two writes are
//    conversations.close / conversations.open -- hiding or restoring a DM or group DM in your own sidebar,
//    the mirror of a Bento archive/unarchive. They move no message and leave no trace in a conversation; a
//    CHANNEL is never closed (that would be /leave), and setConversationOpen refuses one. conversations.open also
//    starts the DM with a person you picked in Bento, once you press Send (openDm). Two are
//    reactions.add / reactions.remove, your own emoji on one message, made only by react() for a reaction you
//    picked in Bento. The last is conversations.mark, how far you have read in a conversation, moved only by mark()
//    for one you marked read or unread in Bento. Sending stays on the explicit composer path in slack-content.js.
//  - Calls are SAME-ORIGIN to app.slack.com with credentials:'include', so the session cookie rides
//    along exactly as it does for the page's own API calls. Rate-limited to stay within Slack's tiers.
//
// This file backfills Slack history read-only: it validates the above plumbing (token present, endpoint
// reachable, forbidden writes refused), then completes channel threads (conversations.replies) and DM /
// group-DM history (conversations.history) within the sync window, and mirrors a DM/group-DM archive by
// closing/opening the conversation, puts your reactions on and marks a DM read or unread. It reports counts only --
// never the token or any message content.

(function () {
  "use strict";
  // Once per Bento copy, like slack-content.js: the one an extension reload left behind can't reach the worker.
  if (window.BentoSlackApi && window.BentoSlackApi.startedWith === window.Bento) return;

  // The ONLY read methods the wrapper will call. Everything else -- bar the five writes below -- is refused.
  var ALLOWED = {
    "conversations.list": 1,
    "conversations.history": 1,
    "conversations.replies": 1,
    "conversations.info": 1,
    "conversations.members": 1,
    "users.conversations": 1,
    "users.info": 1,
    "users.list": 1,
    "search.messages": 1,
    "search.modules.messages": 1,
    "search.modules.people": 1,
    "emoji.list": 1,
    "reactions.get": 1,
    "team.info": 1,
    "auth.test": 1,
    "usergroups.list": 1,
    "drafts.list": 1
  };
  // The ONLY writes permitted: close/open a DM or group DM in the sidebar, mirroring a Bento archive or to write to
  // someone new, add or remove your own reaction, and move your own read mark. No message is sent or changed. Kept apart from ALLOWED so
  // the read-only guarantee above is still exact, and so the probe's "a write is refused" check (chat.postMessage)
  // still holds for everything but these.
  var ALLOWED_WRITES = {
    "conversations.close": 1,
    "conversations.open": 1,
    "conversations.mark": 1,
    "reactions.add": 1,
    "reactions.remove": 1
  };
  var RATE_MS = 1300; // Tier-3 is ~50/min; ~1.3s between calls keeps us under it with margin.

  function readConfig() {
    try {
      return JSON.parse(window.localStorage.getItem("localConfig_v2") || "{}");
    } catch (e) {
      console.warn("Bento: parsing Slack localConfig failed", e);
      return {};
    }
  }

  // Every workspace this browser is signed into, with its per-team token. The token never leaves here.
  function allTeams() {
    var cfg = readConfig();
    var teams = (cfg && cfg.teams) || {};
    return Object.keys(teams).map(function (id) {
      var t = teams[id] || {};
      return { id: id, name: t.name || "", domain: t.domain || "", token: t.token || "" };
    });
  }

  // Those with a token, the one open in this page first.
  function signedInTeams() {
    var active = readConfig().lastActiveTeamId;
    return allTeams().filter(function (t) { return !!t.token; })
      .sort(function (a, b) { return (b.id === active) - (a.id === active); });
  }

  var CALL_TIMEOUT_MS = 30000; // a request Slack never answers must not leave a read running for good
  var QUICK_TIMEOUT_MS = 5000; // the same for one Scott is waiting to see
  var TICK_MS = 5000; // the longest wait the worker takes on in one go

  // Every wait here is timed by the worker (common.js bgTick): Chrome slows a hidden tab's own timers, and
  // Slack is nearly always hidden. An answer that comes back early means the worker went away rather than
  // that the time is up, so the page waits that part out itself and Slack never gets a burst of calls.
  async function wait(ms) {
    for (var left = ms; left > 0; left -= TICK_MS) {
      var part = Math.min(left, TICK_MS);
      var asked = Date.now();
      await window.Bento.bgTick(part);
      if (Date.now() - asked < part / 2) await new Promise(function (r) { setTimeout(r, part); });
    }
  }

  // One read-only, same-origin Slack API call. Calls go out one at a time in the order they were asked for,
  // so a light read made during a full one shares its pace instead of doubling it.
  var lastCall = 0;
  var timeouts = 0; // requests Slack never answered, for giveUpIfStalled
  var requests = 0; // how many have been made, for the diagnostics
  var hiccups = 0; // those, and every other one that failed without Slack saying no
  var line = Promise.resolve();
  function call(method, token, params) {
    var mine = line.then(function () { return request(method, token, params); });
    line = mine.then(function () { return null; }, function (err) {
      if (!err.refused) hiccups++;
      return null; // the asker handles the failure
    });
    return mine;
  }

  // For what Scott has just done and is waiting to see: made at once, ahead of the reads and outside their pace,
  // and failing rather than waiting when Slack is slow or says to slow down, so it is tried again from the start.
  function quick(method, token, params) {
    return request(method, token, params, true);
  }

  // ``token`` stays local to the caller and this function; it is placed only in the request body to
  // app.slack.com, never anywhere else.
  async function request(method, token, params, hurry) {
    if (!Object.prototype.hasOwnProperty.call(ALLOWED, method)
      && !Object.prototype.hasOwnProperty.call(ALLOWED_WRITES, method)) {
      throw new Error("Bento: refused non-allowlisted Slack method " + method);
    }
    if (!token) throw new Error("Bento: no Slack token");
    var gap = RATE_MS - (Date.now() - lastCall);
    if (gap > 0 && !hurry) await wait(gap);
    lastCall = Date.now();
    requests++;
    var body = new URLSearchParams();
    body.set("token", token);
    var p = params || {};
    Object.keys(p).forEach(function (k) {
      if (p[k] != null) body.set(k, String(p[k]));
    });
    var limit = AbortSignal.timeout(hurry ? QUICK_TIMEOUT_MS : CALL_TIMEOUT_MS);
    var res;
    var payload;
    try {
      res = await fetch("/api/" + method, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body: body.toString(),
        signal: limit
      });
      if (res.ok) payload = await res.json();
    } catch (err) {
      if (limit.aborted && !hurry) timeouts++; // a read in progress is not the one that stalled
      throw err;
    }
    if (res.status === 429 && hurry) throw new Error("Slack asked Bento to slow down");
    if (res.status === 429) {
      var retry = parseInt(res.headers.get("retry-after") || "5", 10);
      await wait((retry + 1) * 1000);
      return request(method, token, params);
    }
    if (!res.ok) throw new Error("Bento: Slack " + method + " HTTP " + res.status);
    if (!payload.ok) {
      var refusal = new Error("Bento: Slack " + method + ": " + (payload.error || "unknown"));
      refusal.refused = true; // Slack's own answer, which asking again won't change
      refusal.code = payload.error || "";
      throw refusal;
    }
    return payload;
  }

  // Stop a read once Slack has left one of its requests unanswered: it is made again shortly, from the start.
  // Whoever asked may have put the failure down to one missing name, so the reads check for themselves.
  function giveUpIfStalled(run) {
    if (timeouts === run.timeouts) return;
    var stalled = new Error("Bento: Slack stopped answering");
    stalled.timedOut = true;
    throw stalled;
  }

  // Report a privacy-safe diagnostic to Bento (counts/flags/workspace names only; NEVER the token or
  // any message text). Routed through the worker (BENTO_DIAG), the same proven path slack-content.js
  // uses -- a direct content-script fetch to 127.0.0.1 is less reliable from app.slack.com.
  function reportDiag(obj) {
    try {
      chrome.runtime.sendMessage(
        { type: "BENTO_DIAG", diag: obj },
        function () { void chrome.runtime.lastError; }
      );
    } catch (e) {
      void e;
    }
  }

  // Started with a read: what its diagnostic line then says of the time it took and the requests made meanwhile.
  function stopwatch() {
    var began = Date.now();
    var first = requests;
    return function () { return { took_s: Math.round((Date.now() - began) / 1000), requests: requests - first }; };
  }

  // Count one event into a run's tally. The keys become the run's single diagnostic line, so they name
  // kinds of event only -- never a conversation, a person or any text.
  function bump(run, key) {
    if (run) run.tally[key] = (run.tally[key] || 0) + 1;
  }

  // Before building the backfill, confirm three things: a token is present, a same-origin
  // read-only call works, and the wrapper refuses writes. Counts only -- no token, no content.
  async function probe() {
    var teams = allTeams();
    var result = {
      slack_probe: 1,
      teams: teams.length,
      teams_with_token: teams.filter(function (t) { return !!t.token; }).length,
      team_names: teams.map(function (t) { return t.name || t.id; }).join("|")
    };
    var current = teams.filter(function (t) { return !!t.token; })[0];
    if (current) {
      try {
        var ti = await call("team.info", current.token, {});
        result.team_info_ok = !!(ti && ti.team);
        result.team_info_name = (ti && ti.team && ti.team.name) || "";
      } catch (e) {
        result.team_info_error = String((e && e.message) || e);
      }
      // Map which read methods this Enterprise Grid token actually allows (conversations.list is
      // restricted here). Each is best-effort; we record ok+count or the error, counts only.
      async function probeMethod(key, method, params, countOf) {
        try {
          var d = await call(method, current.token, params);
          result[key + "_ok"] = true;
          if (countOf) result[key + "_n"] = countOf(d);
        } catch (e) {
          result[key + "_err"] = String((e && e.message) || e).replace(/^Bento: Slack [^:]+: /, "");
        }
      }
      await probeMethod("userconv", "users.conversations", { types: "im,mpim", limit: 50 },
        function (d) { return ((d && d.channels) || []).length; });
      await probeMethod("userlist", "users.list", { limit: 1 },
        function (d) { return ((d && d.members) || []).length; });
      // search.messages is the one enumeration method Enterprise Grid leaves open. Pull a few, learn
      // the result shape, and use a real (channel, ts) from it to test replies/history.
      var chan = "";
      var ts = "";
      var threadTs = "";
      try {
        var sr = await call("search.messages", current.token, {
          query: "to:me", count: 5, sort: "timestamp"
        });
        result.search_ok = true;
        result.search_total = (sr && sr.messages && sr.messages.total) || 0;
        var matches = (sr && sr.messages && sr.messages.matches) || [];
        if (matches[0]) {
          var keys = Object.keys(matches[0]);
          result.search_keys = ["ts", "user", "username", "text", "channel", "permalink", "thread_ts"]
            .filter(function (k) { return keys.indexOf(k) !== -1; }).join(",");
          result.search_has_text = typeof matches[0].text === "string" && matches[0].text.length > 0;
          chan = (matches[0].channel && matches[0].channel.id) || "";
          ts = matches[0].ts || "";
          threadTs = matches[0].thread_ts || "";
        }
      } catch (e) {
        result.search_err = String((e && e.message) || e).replace(/^Bento: Slack [^:]+: /, "");
      }
      result.have_sample = chan && ts ? "yes" : "no";
      if (chan && ts) {
        await probeMethod("history", "conversations.history",
          { channel: chan, latest: ts, inclusive: true, limit: 2 },
          function (d) { return ((d && d.messages) || []).length; });
        await probeMethod("replies", "conversations.replies",
          { channel: chan, ts: threadTs || ts, limit: 3 },
          function (d) { return ((d && d.messages) || []).length; });
      }
      // Prove the wrapper refuses a write method (this throws before any network call).
      try {
        await call("chat.postMessage", current.token, {});
        result.write_refused = false;
      } catch (e3) {
        result.write_refused = /refused/.test(String((e3 && e3.message) || e3));
      }
    }
    reportDiag(result);
  }

  function ymd(ms) {
    var d = new Date(ms);
    function p(n) { return (n < 10 ? "0" : "") + n; }
    return d.getUTCFullYear() + "-" + p(d.getUTCMonth() + 1) + "-" + p(d.getUTCDate());
  }

  var DAY_MS = 86400000;
  var BACKFILL_WINDOW_DAYS = 14; // how far to search when Bento can't say what the account's lookback is
  var ALL_HISTORY_MS = Date.UTC(2013, 0, 1); // "all mail" starts here: before Slack existed

  // A workspace's Bento account id: the Enterprise Grid ORG id (E…) when the token belongs to a grid,
  // so Red Hat's three workspaces fold into one "Red Hat Slack" account; otherwise the standalone
  // team id (T…), so a personal workspace like fatherlinux stays its own account. The org id comes
  // from team.info (enterprise.id / enterprise_id); falls back to the team id when not a grid. ``guess``
  // marks an answer Slack didn't give; the others are remembered for as long as the page is open. ``ask`` is
  // ``quick`` when Scott is waiting.
  var _accountCache = Object.create(null);
  async function accountFor(team, ask) {
    if (_accountCache[team.id]) return _accountCache[team.id];
    try {
      var ti = await (ask || call)("team.info", team.token, {});
      var t = ti && ti.team;
      var ent = t && (t.enterprise_id || (t.enterprise && t.enterprise.id));
      var entName = t && (t.enterprise_name || (t.enterprise && t.enterprise.name));
      _accountCache[team.id] = { id: ent || team.id, name: entName || team.name || team.id, grid: !!ent };
      return _accountCache[team.id];
    } catch (e) {
      return { id: team.id, name: team.name || team.id, grid: false, guess: true };
    }
  }

  // A grid account spans workspaces, so label it with its resolved name tagged as a grid rather than a bare
  // id; account-specific identifiers stay out of the repo and come from Slack metadata at runtime.
  function accountLabel(acct) {
    return acct.grid ? (acct.name || "Slack") + " (grid)" : acct.name || acct.id;
  }

  // DRY RUN (no ingest yet): for every signed-in workspace, resolve its Bento account (grid org id vs
  // standalone team id) and count "to:me" messages in the window, so we can confirm the 3 Red Hat
  // workspaces fold into one E… account, spot a separate personal (fatherlinux/T…) workspace, and size
  // the backfill -- all before writing a row. Counts and ids only; never message text or the token.
  async function dryRun(cutoffMs) {
    var floor = cutoffMs || (Date.now() - BACKFILL_WINDOW_DAYS * DAY_MS);
    var after = ymd(floor);
    var cfg = readConfig();
    var teams = allTeams();
    var detail = [];
    for (var i = 0; i < teams.length; i++) {
      var t = teams[i];
      if (!t.token) { detail.push(t.id + "/" + (t.name || "?") + ":notoken"); continue; }
      var acct = await accountFor(t);
      var total = "err";
      try {
        var sr = await call("search.messages", t.token, {
          query: "to:me after:" + after, count: 1, sort: "timestamp"
        });
        total = (sr && sr.messages && sr.messages.total) || 0;
      } catch (e) { void e; }
      // team(domain) -> account[grid] : windowed count
      detail.push(
        t.id + "(" + (t.domain || "?") + ")->" + acct.id + "[" + (acct.grid ? "grid" : "standalone") +
        "]:" + total);
    }
    reportDiag({
      slack_dryrun: 1,
      after: after,
      window_days: BACKFILL_WINDOW_DAYS,
      teams: teams.length,
      last_active: (cfg && cfg.lastActiveTeamId) || "",
      detail: detail.join(" | ")
    });
  }

  // ---- Backfill -------------------------------------------------------------
  // Pull the window's DMs, mentions and threads the DOM never rendered, and ingest them into Bento
  // under the resolved account. Scott's Slack inbox = the UNION of search.messages queries, all bounded
  // by after:<window> (Enterprise Grid blocks conversations.list/users.conversations, so search is the
  // only enumeration): "to:me" (DMs/group DMs), "<@Uself>" and "<!subteam^S…>" (channel mentions of him
  // or a group he's in), and "from:me" (threads he posted in). Thread bodies + the starter come from
  // conversations.replies; names from a users.info cache. Read-only throughout; token never leaves here.

  var SNIPPET_LEN = 200;
  var INGEST_SETTLE_MS = 4000; // from the last rows handed over to the inbox list that names them
  var SEARCH_PAGE = 100;      // search.messages max count per page.
  var LIGHT_PAGE = 20;        // the newest of each search, for the read made every five minutes.
  var MAX_SEARCH_PAGES = 20;  // hard cap so a wide window can't page forever.
  var MAX_THREADS = 400;      // cap thread fan-out (each costs a conversations.replies call).

  function snippet(s) {
    var one = (s || "").replace(/\s+/g, " ").trim();
    return one.length > SNIPPET_LEN ? one.slice(0, SNIPPET_LEN) : one;
  }
  // Slack permalinks for a threaded reply carry ?thread_ts=<root>. A top-level message has none;
  // then the message's own ts is its thread id. Returns the root ts string, or "".
  function threadTsFromPermalink(url) {
    try {
      var m = String(url || "").match(/[?&]thread_ts=([0-9.]+)/);
      return m ? m[1] : "";
    } catch (e) { return ""; }
  }

  // ---- Slack conversation typing, grouping & naming -------------------------------------------
  // "dm" (1:1), "mpim" (group DM), "channel" (public/private), or "" when what is known doesn't settle it.
  // The id settles only a DM (D…): on Enterprise Grid a group DM's id is C-prefixed like a channel's, and an
  // old private channel's is G-prefixed like a group DM's. Nor does a bare is_channel/is_group/is_private
  // flag: Grid sets it on group DMs too. A group DM's name is "mpdm-a--b--c-1"; any other name is a channel's.
  function slackChannelType(chan, cid) {
    var name = (chan && chan.name) || "";
    if ((chan && chan.is_im) || String(cid || (chan && chan.id) || "").charAt(0) === "D") return "dm";
    if ((chan && chan.is_mpim) || name.indexOf("mpdm-") === 0) return "mpim";
    return name ? "channel" : "";
  }

  // Bento thread grouping id by conversation type (Scott's spec):
  //  - DM / group DM: ONE conversation per channel -> the channel id ALONE, so the whole
  //    lookback-window back-and-forth collapses into a single row (like Gmail, one thread per person).
  //  - channel thread reply: the thread_ts (the thread stays grouped).
  //  - channel top-level message/mention with no thread: its own ts (stands alone).
  function slackThreadId(type, cid, ts, threadTs) {
    if (type === "dm" || type === "mpim") return cid;
    if (threadTs) return threadTs;
    return ts;
  }

  // Resolve Slack's "<@U123>" / "<@U123|handle>" id-mentions in body text to "@DisplayName" using the
  // users.info cache (only the API knows these ids; the DOM scrape already shows @names). Everything
  // else (<url|label>, <#C…|name>, *bold*, _italic_, `code`, ```blocks```) stays raw for the web UI.
  async function resolveMentions(text, nameOf) {
    if (!text || text.indexOf("<@") < 0) return text || "";
    var re = /<@([A-Z0-9]+)(?:\|[^>]*)?>/g;
    var mm;
    var map = Object.create(null);
    while ((mm = re.exec(text))) {
      if (map[mm[1]] === undefined) map[mm[1]] = await nameOf(mm[1]);
    }
    return text.replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, function (_, id) {
      var nm = map[id];
      return nm ? "@" + nm : "@" + id;
    });
  }

  // The one-line title candidate from a message's own text (the row title comes from the thread's
  // root message, but each message still carries its own first line as its subject).
  function firstLine(s) {
    var lines = (s || "").split("\n");
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i].replace(/\s+/g, " ").trim();
      if (ln) return ln.length > SNIPPET_LEN ? ln.slice(0, SNIPPET_LEN) : ln;
    }
    return "";
  }

  // Conversation id -> { type, chip }, as last settled by channelMeta in this page.
  var _known = Object.create(null);

  // Resolve a channel's {type, chip} once and cache it. ``chip`` is the conversation DESCRIPTOR shown
  // on the row: "#channel" for a channel, "DM" for a 1:1, "Group DM" for an mpim. The row's title and
  // participants carry the actual names, so the chip needs no name lookup. ``type`` is "" when neither the
  // object nor conversations.info settles it: such a conversation's messages are not filed at all, since a
  // group DM taken for a channel splits into a thread per message.
  async function channelMeta(cache, chan, cid, token, dmContext, run) {
    var id = String(cid || (chan && chan.id) || "");
    var type = slackChannelType(chan, id);
    // One that stayed unsettled is looked at again only when there is something new to go by.
    if (cache[id] !== undefined && (cache[id].type || !(type || dmContext))) return cache[id];
    var resolved = chan;
    var source = "flags";
    if (!type && id && token) {
      try {
        var info = await call("conversations.info", token, { channel: id });
        if (info && info.channel) { resolved = info.channel; source = "conversations.info"; }
        else { source = "conversations.info-empty"; }
      } catch (e) {
        void e; // the dm-context backstop may still settle it; the run's tally counts the failure
        source = "conversations.info-error";
      }
      type = slackChannelType(resolved, id);
    }
    // A DM/group-DM context (a "to:me" search match, or completion of a conversation already typed
    // dm/mpim) can NEVER be a channel -- "to:me" matches only DMs and group DMs. So what isn't a DM here is
    // a group DM, even when Grid hid the mpim signal AND conversations.info was refused or nameless.
    if (dmContext && type !== "dm" && type !== "mpim") { type = "mpim"; source = source + "+dm-context"; }
    var chip = "";
    if (type === "dm") {
      chip = "DM";
    } else if (type === "mpim") {
      chip = "Group DM";
    } else if (type) {
      chip = "#" + resolved.name;
    }
    // name/peer feed the "to" line: a Grid group DM's "mpdm-" name lists its members' handles, and a
    // 1:1 DM's ``user`` is the other party (Grid refuses conversations.members for our token).
    cache[id] = {
      type: type, chip: chip,
      name: (resolved && resolved.name) || "",
      peer: (resolved && resolved.user) || ""
    };
    // Remembered beyond this run for the DOM scrape, which can't tell a Grid group DM from a channel.
    if (type) _known[id] = { type: type, chip: chip };
    // Once per conversation (the cache gates this body): the type assigned and where it came from. This
    // is how a misclassified group DM shows on live.
    bump(run, "type_" + (type || "unsettled"));
    bump(run, "typed_by_" + source);
    return cache[id];
  }

  // Ask Slack what kind of conversation the page has open, for the DOM scrape. Resolves to its type, or ""
  // when Slack won't say. The active workspace is asked first: the others don't know its conversations.
  async function settleType(cid) {
    var teams = signedInTeams();
    for (var i = 0; i < teams.length && !_known[cid]; i++) {
      await channelMeta(Object.create(null), null, cid, teams[i].token, false, null);
    }
    return _known[cid] ? _known[cid].type : "";
  }

  // Mirror a Bento archive/unarchive of a DM or group DM: close it in Slack's sidebar (conversations.close) or
  // restore it (conversations.open). conversations.info is asked first -- it names the type AUTHORITATIVELY and
  // identifies the workspace token that can act on the conversation. A CHANNEL is refused outright: in a channel
  // /close would mean /leave, which Bento never does, so a channel's archive is left Bento-local. Returns
  // { ok:true, type } once Slack has confirmed the write, else { ok:false, reason } -- "channel" (refused, not a
  // failure), "unsettled"/"not-found"/"no-token" (Slack never named it), so the caller never retries a refusal
  // but can wait out a tab that hasn't settled. The token stays local to this function, as everywhere here.
  async function setConversationOpen(cid, open, deadline) {
    onTime(deadline);
    var teams = signedInTeams();
    if (!teams.length) return { ok: false, reason: "no-token" };
    var reached = false;
    for (var i = 0; i < teams.length; i++) {
      var info;
      try {
        info = await quick("conversations.info", teams[i].token, { channel: cid });
      } catch (e) {
        if (e && e.refused && e.code !== "ratelimited") continue; // Slack said no for this token: not this workspace's conversation
        throw e; // a transport hiccup, not Slack's answer: let the caller hold and try again
      }
      reached = true;
      var type = slackChannelType(info && info.channel, cid);
      if (type === "channel") return { ok: false, reason: "channel" }; // a channel is NEVER closed
      if (type !== "dm" && type !== "mpim") return { ok: false, reason: "unsettled" };
      _known[cid] = { type: type, chip: type === "dm" ? "DM" : "Group DM" };
      await quick(open ? "conversations.open" : "conversations.close", teams[i].token, { channel: cid });
      return { ok: true, type: type };
    }
    return { ok: false, reason: reached ? "unsettled" : "not-found" };
  }

  // Whether Slack holds an unsent draft of Scott's for conversation ``cid``, or for its thread ``root``. Slack keeps
  // one draft per conversation for all his tabs and devices, and sending from any of them clears it, so the box in
  // one tab can't settle it. true, false, or null when Slack's answer doesn't: it is not a documented call, so a
  // refusal, a cut-off list or a draft without a readable destination all count as not knowing (a2904). Only the
  // destination is read, never the words. A send waits on it, so it is asked ahead of any read under way (a2955).
  async function hasDraft(cid, root) {
    var teams = allTeams().filter(function (t) { return !!t.token; });
    var known = teams.length > 0;
    for (var i = 0; i < teams.length; i++) {
      var answer;
      try {
        answer = await quick("drafts.list", teams[i].token, { limit: 100 });
      } catch (err) {
        console.warn("Bento: Slack didn't list its drafts", err);
        known = false;
        continue;
      }
      if (!Array.isArray(answer.drafts) || answer.has_more) known = false;
      var drafts = Array.isArray(answer.drafts) ? answer.drafts : [];
      for (var j = 0; j < drafts.length; j++) {
        var draft = drafts[j] || {};
        if (draft.is_deleted || draft.is_sent) continue;
        if (!Array.isArray(draft.destinations)) { known = false; continue; }
        for (var k = 0; k < draft.destinations.length; k++) {
          var to = draft.destinations[k] || {};
          if (!to.channel_id) known = false;
          else if (to.channel_id === cid && String(to.thread_ts || "") === (root || "")) return true;
        }
      }
    }
    return known ? false : null;
  }

  // Take Scott's ``name`` off a message. It can be there with a skin tone, which is another name to Slack.
  async function removeReaction(token, at, name) {
    try {
      await quick("reactions.remove", token, Object.assign({ name: name }, at));
      return;
    } catch (e) {
      if (e.code !== "no_reaction") throw e;
    }
    var uid = await myUserId(token, quick);
    var got;
    try {
      got = await quick("reactions.get", token, { channel: at.channel, timestamp: at.timestamp, full: true });
    } catch (e) {
      if (!e.refused) throw e;
      return; // Slack has said it isn't there, and won't say more
    }
    var toned = ((got.message && got.message.reactions) || []).filter(function (r) {
      return r.name.indexOf(name + "::skin-tone-") === 0 && (r.users || []).indexOf(uid) !== -1;
    });
    for (var i = 0; i < toned.length; i++) {
      await quick("reactions.remove", token, Object.assign({ name: toned[i].name }, at));
    }
  }

  // Slack's ways of saying this workspace doesn't have the conversation or the person, or can't look people up, when
  // another of the same account may.
  var NOT_HERE = { channel_not_found: 1, not_in_channel: 1, team_access_not_granted: 1, team_is_restricted: 1,
    user_not_found: 1, users_not_found: 1 };

  // Past its ``deadline`` the worker has stopped listening and will ask again, so nothing more is changed in Slack.
  function onTime(deadline) {
    if (Date.now() > deadline) throw new Error("Slack was too slow");
  }

  // Run ``change(token)`` as the signed-in workspace of ``account`` that has the conversation, the open one first. One
  // person can have a user in each of two workspaces that share a channel, and a reaction or a read mark must come from
  // the one the conversation is in. An account filed before its id was known matches none, and then any may be tried.
  // Resolves to what ``change`` does; rejects when it isn't done, with ``refused`` when Slack said no.
  async function inWorkspace(account, deadline, change) {
    onTime(deadline);
    var teams = signedInTeams();
    if (!teams.length) throw new Error("Slack isn't signed in");
    var mine = [];
    var unplaced = false;
    for (var i = 0; i < teams.length; i++) {
      var acct = teams[i].id === account ? { id: account } : await accountFor(teams[i], quick);
      if (acct.id === account) mine.push(teams[i]);
      else if (acct.guess) unplaced = true;
    }
    if (!mine.length && unplaced) throw new Error("Slack didn't say which workspace this is");
    if (!mine.length) mine = teams;
    for (var j = 0; j < mine.length; j++) {
      try {
        onTime(deadline);
        return await change(mine[j].token);
      } catch (e) {
        if (!NOT_HERE[e.code] || j === mine.length - 1) throw e;
      }
    }
  }

  // Who Slack finds for a name Scott typed for a new message: ``{ account, name }`` -> ``{ people: [{ id, name, headline,
  // connected }] }``, in Slack's order. The list of every member is refused on Grid, so this is the search behind Slack's
  // own people directory. The headline is what tells two of one name apart: their title, or else their handle.
  function findPeople(want) {
    return inWorkspace(want.account, want.deadline, async function (token) {
      var found = await quick("search.modules.people", token, { module: "people", query: want.name, count: 25, page: 1 });
      var people = (Array.isArray(found.items) ? found.items : []).map(function (who) {
        var profile = who.profile || {};
        return { id: who.id, name: profile.real_name || profile.display_name || who.username || "",
          headline: profile.title || (who.username ? "@" + who.username : ""), connected: true };
      });
      return { people: people };
    });
  }

  // Open the DM with one person, by member id, for a message Scott has pressed Send on: ``{ account, user }`` ->
  // ``{ cid }``. Slack makes it if there is none and otherwise gives the one he has; the other person sees nothing until
  // a message arrives. Only a DM that Slack says is with that very person will do: the send then goes where ``cid`` is.
  function openDm(want) {
    return inWorkspace(want.account, want.deadline, async function (token) {
      var dm = (await quick("conversations.open", token, { users: want.user, return_im: true })).channel || {};
      if (dm.is_im === true && dm.user === want.user && /^D[A-Z0-9]+$/.test(dm.id || "")) return { cid: dm.id };
      var other = new Error("Slack didn't open a conversation with the person you picked");
      other.refused = true;
      throw other;
    });
  }

  // Put Scott's reaction on one message, or take it off, and take off those it replaces: ``{ account, cid, ts, name,
  // remove, replaces }``, emoji by Slack's names. The new one goes on first, so if Slack refuses it he keeps the old
  // one. Asking twice changes nothing.
  function setReaction(want) {
    var at = { channel: want.cid, timestamp: want.ts };
    var off = (want.remove ? [want.name] : []).concat(want.replaces || []);
    return inWorkspace(want.account, want.deadline, async function (token) {
      if (!want.remove) {
        await quick("reactions.add", token, Object.assign({ name: want.name }, at)).catch(function (e) {
          if (e.code !== "already_reacted") throw e;
        });
      }
      for (var j = 0; j < off.length; j++) await removeReaction(token, at, off[j]);
    });
  }

  // Mark a DM or group DM read or unread: ``{ account, cid, read }``. Slack keeps how far he has read, so read is up
  // to the newest message and unread is up to the one before it, as its own Mark unread does. It tells all his
  // devices, whatever this page has open. Asking twice changes nothing. Slack is then asked where the mark is, when
  // it says: a page he has the conversation open in may have read it again.
  function setReadMark(want) {
    return inWorkspace(want.account, want.deadline, async function (token) {
      var latest = (await quick("conversations.history", token, { channel: want.cid, limit: 2 })).messages || [];
      if (!latest.length) return; // nothing said there, so nothing to have read
      var newest = latest[0].ts;
      var before = latest[1] ? latest[1].ts : (Math.floor(newest) - 1) + ".000000"; // nothing earlier: any moment before it
      var upTo = want.read ? newest : before;
      await quick("conversations.mark", token, { channel: want.cid, ts: upTo });
      var lastRead = ((await quick("conversations.info", token, { channel: want.cid })).channel || {}).last_read;
      if (!lastRead || (Number(lastRead) >= Number(newest)) === want.read) return;
      var unmoved = new Error(want.read ? "Slack still shows it unread" : "Slack still shows it read");
      unmoved.refused = true;
      throw unmoved;
    });
  }

  // One change at a time, in the order they were asked for: a change of mind must never land before what it changes.
  var _changing = Promise.resolve();
  function inOrder(change) {
    return function () {
      var asked = arguments;
      var mine = _changing.then(function () { return change.apply(null, asked); });
      _changing = Promise.allSettled([mine]); // the next goes ahead either way; the asker hears of a failure
      return mine;
    };
  }

  // The Slack API carries reactions on a message as [{name, count, users}]. Map to Bento's
  // [{emoji: ":name:", count, mine, reactors}] -- the server demojizes the shortcode to Unicode on ingest, and
  // keeps a workspace's custom emoji as the literal ":name:". ``mine`` is Scott's own. ``reactors`` is who
  // reacted, each ``users`` id resolved to a display name via nameOf (cached users.info), so the reader can
  // show them on hover (a2875). A skin tone is dropped, so one thumbs-up is one pill whoever's hand it is. []
  // when there are none. Async because name resolution is.
  async function mapSlackReactions(m, selfId, nameOf) {
    var byName = Object.create(null);
    var order = [];
    ((m && m.reactions) || []).forEach(function (r) {
      if (!r || !r.name) return;
      var name = r.name.replace(/::skin-tone-\d$/, "");
      var pill = byName[name];
      if (!pill) { pill = byName[name] = { emoji: ":" + name + ":", count: 0, _users: [] }; order.push(name); }
      pill.count += r.count || 1;
      (r.users || []).forEach(function (u) { if (u && pill._users.indexOf(u) === -1) pill._users.push(u); });
      if (selfId && (r.users || []).indexOf(selfId) !== -1) pill.mine = true;
    });
    var out = [];
    for (var i = 0; i < order.length; i++) {
      var pill = byName[order[i]];
      var users = pill._users;
      delete pill._users;
      if (nameOf && users.length) {
        var names = [];
        for (var j = 0; j < users.length; j++) {
          var nm = await nameOf(users[j]);
          if (nm && names.indexOf(nm) === -1) names.push(nm);  // one name per person, in order
        }
        if (names.length) pill.reactors = names;
      }
      out.push(pill);
    }
    return out;
  }

  // The files on a message, for Bento to list by name: { id, name, mime, size, link, url }. ``url`` is where the
  // worker fetches the contents, "" for a file kept outside Slack (a Google Doc, say), which opens by its ``link``.
  // A deleted one, or one the workspace's plan hides, is only a husk and is left out.
  function slackFiles(m) {
    return ((m && m.files) || []).filter(function (f) {
      return f && f.id && f.mode !== "tombstone" && f.mode !== "hidden_by_limit";
    }).map(function (f) {
      var url = f.url_private || "";
      return { id: f.id, name: f.name || f.title || "", mime: f.mimetype || "", size: f.size || 0, link: f.permalink || "",
        url: url.indexOf("https://files.slack.com/") === 0 ? url : "" };
    });
  }

  // A search.messages match -> a Bento message. ``meta`` is the channel's {type, chip}; ``cid`` its id;
  // ``textBody`` has had id-mentions resolved by the caller. Grouping follows the conversation (see
  // slackThreadId); the per-message subject is its own first line (the ROW title comes from the thread
  // root, server-side); the chip is the conversation descriptor.
  async function searchMatchToMsg(m, meta, cid, name, textBody, selfId, avatarUrl, toLine, nameOf) {
    var ts = m.ts || "";
    var threadTs = threadTsFromPermalink(m.permalink) || m.thread_ts || "";
    var msg = {
      source: "slack",
      source_message_id: ts || null,
      source_thread_id: slackThreadId(meta.type, cid, ts, threadTs) || ts || null,
      from_name: name || m.username || m.user || "",
      // The name came from the API (users.info via nameOf), so it is authoritative: it wins over a DOM
      // scrape's rendered name, which keeps a sender from flipping between a real name and a handle.
      from_name_sourced: true,
      // Who else is in this DM / group DM, Gmail-style; "" for channels (shown by #name, not a to-line).
      to: toLine || "",
      // Mark Scott's own messages so the server can title a DM by the OTHER party, not his own reply.
      from_address: (selfId && m.user && m.user === selfId) ? "self" : "",
      subject: firstLine(textBody) || snippet(textBody) || "(slack)",
      chip: meta.chip || "",
      date: ts,
      snippet: snippet(textBody),
      body_text: textBody,
      body_html: "",
      eml: "",
      reactions: await mapSlackReactions(m, selfId, nameOf),
      files: slackFiles(m),
      // Slack's own canonical message URL, for "Open in Slack". search.messages returns it.
      permalink: m.permalink || "",
      // Sender's profile photo (image_72); Bento caches/serves it, "" falls back to an initial.
      avatar_url: avatarUrl || ""
    };
    var n = parseFloat(ts);
    if (isFinite(n)) msg.ts = n;
    return msg;
  }

  // A conversations.replies message -> a Bento message. A channel thread groups under its root ts; a DM
  // thread folds into that day's DM bucket (slackThreadId). ``name`` is the pre-resolved sender name,
  // ``textBody`` the mention-resolved text.
  async function replyToMsg(m, meta, cid, rootTs, name, textBody, selfId, avatarUrl, toLine, nameOf) {
    var ts = m.ts || "";
    var msg = {
      source: "slack",
      source_message_id: ts || null,
      source_thread_id: slackThreadId(meta.type, cid, ts, rootTs) || rootTs || ts || null,
      from_name: name || m.username || m.user || "",
      // The name came from the API (users.info via nameOf), so it is authoritative: it wins over a DOM
      // scrape's rendered name, which keeps a sender from flipping between a real name and a handle.
      from_name_sourced: true,
      // Who else is in this DM / group DM, Gmail-style; "" for channels (shown by #name, not a to-line).
      to: toLine || "",
      // Mark Scott's own messages so the server can title a DM by the OTHER party, not his own reply.
      from_address: (selfId && m.user && m.user === selfId) ? "self" : "",
      subject: firstLine(textBody) || snippet(textBody) || "(slack)",
      chip: meta.chip || "",
      date: ts,
      snippet: snippet(textBody),
      body_text: textBody,
      body_html: "",
      eml: "",
      reactions: await mapSlackReactions(m, selfId, nameOf),
      files: slackFiles(m),
      reactions_read: true, // history and replies carry every reaction, so none here means none
      // conversations.replies rarely carries a permalink; "" preserves any the root search match set.
      permalink: m.permalink || "",
      // Sender's profile photo (image_72); Bento caches/serves it, "" falls back to an initial.
      avatar_url: avatarUrl || ""
    };
    var n = parseFloat(ts);
    if (isFinite(n)) msg.ts = n;
    return msg;
  }

  function ingest(accountId, accountName, messages, observedAt) {
    if (!messages.length) return;
    try {
      chrome.runtime.sendMessage({
        type: "BENTO_BATCH",
        source: "slack",
        account: accountId,
        account_name: accountName,
        messages: messages,
        labels: [],
        // view "history": these rows come from the web-API read of past messages, not an inbox view, so it
        // never reconciles anything away -- the same meaning the empty view carried, now named for the
        // server's causal check (a2985). observed_at is the START of the walk that read these rows, threaded
        // in on run.observedAt so every batch and the truth from one walk share the one start time.
        view: "history",
        observed_at: observedAt,
        reconcile: false,
        manual: false,
        sweep: true         // backfill rows are not "new foreground mail"; don't trigger a quick sweep.
      }, function () { void chrome.runtime.lastError; });
    } catch (e) { void e; }
  }

  // A user's small profile photo ONLY when it's a real upload on Slack's CDN (*.slack-edge.com).
  // Slack returns a secure.gravatar.com image_72 as the default; we reject that (no Gravatar) so "" ->
  // coloured initial, and so we never store a URL the avatar endpoint would refuse to serve.
  function slackCdnPhoto(prof) {
    if (!prof) return "";
    var url = prof.image_72 || prof.image_48 || prof.image_192 || "";
    return /^https:\/\/[a-z0-9.-]*\.slack-edge\.com\//i.test(url) ? url : "";
  }

  // Resolve user id -> display name AND small profile photo, cached per run from ONE users.info call
  // (read-only, allowlisted). The returned function yields the name (back-compat); its .avatar(uid)
  // method yields profile.image_72 (falling back to image_48/image_192), "" when unavailable.
  function makeNameResolver(token) {
    var cache = Object.create(null); // uid -> { name, handle, avatar, email }
    async function ensure(uid) {
      if (!uid) return { name: "", handle: "", avatar: "", email: "" };
      if (cache[uid] !== undefined) return cache[uid];
      cache[uid] = { name: "", handle: "", avatar: "", email: "" };
      try {
        var d = await call("users.info", token, { user: uid });
        var u = d && d.user;
        var prof = u && u.profile;
        cache[uid] = {
          // One name per user: the REAL name from users.info. Slack renders the real name in the
          // app (a message's sender, a group DM's member list), so taking it here makes the backfill
          // agree with the DOM scrape instead of showing a handle ("jparrish") beside a real name
          // ("June Parrish") for the same person. Fall back to the handle only when no real name.
          name: (prof && prof.real_name) || (u && u.real_name) ||
            (prof && prof.display_name) || (u && u.name) || "",
          // The handle ("tquill"): a Grid group DM's members are known only by the handles in its
          // "mpdm-a--b--c-1" name, so the "to" line matches them against users we've already fetched.
          handle: (u && u.name) || "",
          // Only a REAL uploaded photo on Slack's own CDN. Slack serves a secure.gravatar.com URL as
          // image_72 when the user has no custom photo -- that's not a real photo, Scott's rule is no
          // Gravatar, and Bento's avatar endpoint only serves *.slack-edge.com anyway. "" -> initial.
          avatar: slackCdnPhoto(prof),
          // profile.email: present for same-org users on Grid. This is the fallback source for Gmail
          // sender photos (lookupByEmail is refused for our token type), so we stamp Gmail senders whose
          // address matches a Slack user we've already fetched. No extra Slack call -- same users.info.
          email: (prof && prof.email) || ""
        };
      } catch (e) { void e; }
      return cache[uid];
    }
    var resolve = async function (uid) { return (await ensure(uid)).name; };
    resolve.avatar = async function (uid) { return (await ensure(uid)).avatar; };
    resolve.handle = async function (uid) { return (await ensure(uid)).handle; };
    // The real name of a cached user with this handle, or "" (no Slack call: Grid offers no
    // handle -> user lookup our token may use, so an unseen handle is left for the server to resolve).
    resolve.byHandle = function (handle) {
      for (var uid in cache) {
        var e = cache[uid];
        if (e && e.handle && e.handle === handle) return e.name;
      }
      return "";
    };
    // Every cached user with BOTH an email and a photo, as [{email, image_url}] for the server to
    // cache and stamp onto matching Gmail senders.
    resolve.harvest = function () {
      var out = [];
      for (var uid in cache) {
        var e = cache[uid];
        if (e && e.email && e.avatar) out.push({ email: e.email, image_url: e.avatar });
      }
      return out;
    };
    // Counts for a diag: how many users we fetched, and how many carried an email / a photo. This is
    // how we confirm whether Grid's users.info exposes profile.email at all.
    resolve.stats = function () {
      var seen = 0, withEmail = 0, withPhoto = 0;
      for (var uid in cache) {
        var e = cache[uid]; seen++;
        if (e && e.email) withEmail++;
        if (e && e.avatar) withPhoto++;
      }
      return { seen: seen, withEmail: withEmail, withPhoto: withPhoto };
    };
    return resolve;
  }

  // The handles in a Grid group DM's canonical name: "mpdm-jparrish--tquill--scott-1" ->
  // ["jparrish", "tquill", "scott"]. [] for any other name.
  function mpdmHandles(name) {
    var n = String(name || "");
    if (n.indexOf("mpdm-") !== 0) return [];
    return n.slice(5).replace(/-\d+$/, "").split("--").filter(function (h) { return !!h; });
  }

  // Resolve a conversation id -> its members as { uids, handles }, cached per run. conversations.members
  // first; Grid refuses it for our token (enterprise_is_restricted), and after the first refusal we stop
  // asking. The fallback is the conversation itself: a group DM's "mpdm-" name lists its members'
  // handles, and a 1:1 DM's ``user`` is the other party. The name comes from the search match when it
  // carried one (channelMeta keeps it), else one conversations.info call. Empty when nothing is known,
  // so the "to" line simply doesn't show rather than breaking the backfill.
  function makeMembersResolver(token, metaCache, run) {
    var cache = Object.create(null); // cid -> { uids: [...], handles: [...] }
    var restricted = false;
    return async function (cid) {
      if (!cid) return { uids: [], handles: [] };
      if (cache[cid] !== undefined) return cache[cid];
      var out = { uids: [], handles: [] };
      var src = "none";
      var err = "";
      if (!restricted) {
        var cursor = "";
        for (var p = 0; p < 5; p++) {
          var params = { channel: cid, limit: 100 };
          if (cursor) params.cursor = cursor;
          var d;
          try {
            d = await call("conversations.members", token, params);
          } catch (e) {
            err = String((e && e.message) || e).replace(/^Bento: Slack [^:]+: /, "");
            if (/restricted|not_allowed|missing_scope/.test(err)) restricted = true;
            break;
          }
          var ms = (d && d.members) || [];
          for (var i = 0; i < ms.length; i++) out.uids.push(ms[i]);
          cursor = (d && d.response_metadata && d.response_metadata.next_cursor) || "";
          if (!cursor) break;
        }
        if (out.uids.length) src = "members";
      }
      if (!out.uids.length) {
        var meta = (metaCache && metaCache[cid]) || {};
        var name = meta.name || "";
        var peer = meta.peer || "";
        if (!mpdmHandles(name).length && !peer) {
          try {
            var info = await call("conversations.info", token, { channel: cid });
            var ch = (info && info.channel) || {};
            name = ch.name || name;
            peer = ch.user || peer;
          } catch (e) {
            err = err || String((e && e.message) || e).replace(/^Bento: Slack [^:]+: /, "");
          }
        }
        var hs = mpdmHandles(name);
        if (hs.length) { out.handles = hs; src = "mpdm-name"; }
        else if (peer) { out.uids = [peer]; src = "im-user"; }
      }
      cache[cid] = out;
      // Where this DM/group DM's members came from, so an empty "to" line can be told from a refused call.
      bump(run, "members_" + src);
      if (err) bump(run, "members_refused");
      return out;
    };
  }

  // The "to" line for a DM / group DM message, as Gmail shows it: the OTHER members (everyone but
  // the author), one name each, with Scott shown as "me" and listed last. "" when the members are
  // unknown. ``senderUid`` is this message's author; excluding it means a 1:1 DM reads "to me" /
  // "to <them>" and a group DM reads "to <them…>, me", like a mail thread. For a 1:1 DM known only
  // by its other party, Scott is the implicit second member. A member known only by a handle we
  // haven't fetched goes out as "@handle"; the server turns that into a name from mail it has seen.
  async function toLineFor(members, senderUid, selfId, nameOf) {
    var uids = (members && members.uids) || [];
    var handles = (members && members.handles) || [];
    if (!uids.length && !handles.length) return "";
    // A SELF-DM -- an `im` whose only member is Scott himself -- has no OTHER party to name: it is a
    // note-to-self. Emit "me" so the server (is_self_addressed) marks it self-addressed and keeps its
    // thread in the inbox, resurfacing it unread -- the QE/QA path. Guarded on selfId being known, no
    // handle present, and EVERY known member being Scott (so a 1:1 DM, which carries the other party, and
    // a group DM, which carries handles or other uids, never match). This runs BEFORE the lone-member
    // backfill below, which would otherwise append selfId and mask a self-DM as an empty "to" line.
    if (selfId && !handles.length && uids.length) {
      var onlyMe = true;
      var sawMe = false;
      for (var k = 0; k < uids.length; k++) {
        if (!uids[k]) continue;
        if (uids[k] === selfId) sawMe = true;
        else { onlyMe = false; break; }
      }
      if (onlyMe && sawMe) return "me";
    }
    if (!handles.length && uids.length === 1 && selfId && uids[0] !== selfId) uids = uids.concat([selfId]);
    var names = [];
    var hasMe = false;
    for (var i = 0; i < uids.length; i++) {
      var uid = uids[i];
      if (!uid) continue;
      if (senderUid && uid === senderUid) continue; // the author isn't one of their own recipients
      if (selfId && uid === selfId) { hasMe = true; continue; }
      var nm = await nameOf(uid);
      if (nm) names.push(nm);
    }
    if (handles.length) {
      var senderHandle = senderUid ? await nameOf.handle(senderUid) : "";
      var selfHandle = selfId ? await nameOf.handle(selfId) : "";
      for (var j = 0; j < handles.length; j++) {
        var h = handles[j];
        if (senderHandle && h === senderHandle) continue;
        if (selfHandle && h === selfHandle) { hasMe = true; continue; }
        names.push(nameOf.byHandle(h) || "@" + h);
      }
    }
    if (hasMe) names.push("me");
    return names.join(", ");
  }

  // Scott's own Slack user id for this token (auth.test), cached. "" if unavailable. More reliable
  // than his handle for the mention query ("<@Uxxxx>").
  var _uidCache = Object.create(null);
  async function myUserId(token, ask) {
    if (_uidCache[token] !== undefined) return _uidCache[token];
    var uid = "";
    try {
      var d = await (ask || call)("auth.test", token, {});
      uid = (d && d.user_id) || "";
    } catch (e) { void e; }
    if (uid) _uidCache[token] = uid; // a failed lookup is asked again next run, not remembered
    return uid;
  }

  // Page through ONE search query, folding every new match into the shared ``seen`` dedup set, RETURNING
  // the matched rows (the caller ingests them -- so the same walk can feed a search that only wants the
  // rows, not an inbox write), and collecting CHANNEL threads AND DM/mpim conversations to complete later.
  // Returns { matched, rows }: ``matched`` counts every NEW ts seen (including ones left unfiled), ``rows``
  // are the ingestable messages. ``seen``/``metaCache``/``threads``/``convos`` are shared across every query
  // of a backfill so a message matched by two queries (e.g. a DM that is also a mention) is produced, and
  // counts toward truth, exactly once.
  async function pageSearch(token, query, seen, metaCache, threads, convos, nameOf, selfId, membersOf, run) {
    var matched = 0;
    var rows = [];
    var more = true;
    // "to:me" returns ONLY DMs and group DMs, never channel messages, so every match of this query is a
    // dm/mpim by definition -- the classifier's backstop against a Grid mpim typing as a channel.
    var dmContext = /(^|\s)to:me(\s|$)/.test(String(query || ""));
    var size = run.light ? LIGHT_PAGE : SEARCH_PAGE;
    for (var page = 1; page <= (run.light ? 1 : MAX_SEARCH_PAGES); page++) {
      var sr;
      try {
        sr = await call("search.messages", token, {
          query: query, count: size, page: page, sort: "timestamp", sort_dir: "desc"
        });
      } catch (e) { giveUpIfStalled(run); bump(run, "search_failed"); break; } // still ``more``: this read is not the whole inbox
      var mm = (sr && sr.messages && sr.messages.matches) || [];
      if (!mm.length) { more = false; break; }
      for (var i = 0; i < mm.length; i++) {
        var m = mm[i];
        if (!m.ts || seen[m.ts]) continue;
        seen[m.ts] = 1;
        matched++;
        var chan = m.channel || null;
        var cid = (chan && chan.id) || "";
        var meta = await channelMeta(metaCache, chan, cid, token, dmContext, run);
        if (!meta.type) { bump(run, "unfiled"); continue; } // it stays in ``seen``: unfiled is not gone
        var text = await resolveMentions(m.text || "", nameOf);
        // Resolve the sender name the SAME way as the conversations.history/replies paths (users.info
        // via nameOf), so a message that arrives by both search and history carries one name.
        var nm = m.user ? await nameOf(m.user) : (m.username || "");
        var av = m.user ? await nameOf.avatar(m.user) : "";
        // DMs and group DMs carry a "to" line (who else is in the conversation); channels don't.
        var toLine = (cid && (meta.type === "dm" || meta.type === "mpim"))
          ? await toLineFor(await membersOf(cid), m.user, selfId, nameOf) : "";
        giveUpIfStalled(run);
        rows.push(await searchMatchToMsg(m, meta, cid, nm, text, selfId, av, toLine, nameOf));
        // CHANNEL threads complete via conversations.replies (starter + replies search missed).
        // DM / group DM conversations complete via conversations.history (search returns only the
        // matched messages, so the rest of the back-and-forth — other people's lines — is missing).
        if (cid && meta.type === "channel") {
          var root = threadTsFromPermalink(m.permalink);
          if (root) {
            threads[cid] = threads[cid] || Object.create(null);
            threads[cid][root] = 1;
          }
        } else if (cid && (meta.type === "dm" || meta.type === "mpim")) {
          convos[cid] = meta.type;
        }
      }
      var pages = (sr.messages.paging && sr.messages.paging.pages) || page;
      if (page >= pages) { more = false; break; }
    }
    // Stopped by a refusal or by MAX_SEARCH_PAGES: what was not read must not be taken for "gone".
    if (more) run.complete = false;
    return { matched: matched, rows: rows };
  }

  // The account's lookback in days (0 = all of it), or null when Bento can't say.
  function lookbackDays(accountId) {
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage({ type: "BENTO_LOOKBACK", account: accountId }, function (days) {
          resolve(chrome.runtime.lastError || typeof days !== "number" ? null : days);
        });
        wait(CALL_TIMEOUT_MS).then(function () { resolve(null); }); // no answer must not hold the read up
      } catch (e) {
        console.warn("Bento: could not ask for the lookback", e);
        resolve(null);
      }
    });
  }

  // The searches that together are Scott's Slack inbox, each reaching back to ``after``:
  //  - "to:me": DMs and group DMs addressed to him.
  //  - "<@Uself>": channel messages that @-mention him directly.
  //  - "<!subteam^S…>": channel messages that @-mention a user group he's in.
  //  - "from:me": messages he sent -- a full read pulls the whole thread of each channel one, so a thread
  //    he replied in shows as one conversation with a #channel chip.
  // Which groups he is in may be refused on Enterprise Grid; then there are none to search for. A refusal is
  // remembered per token like an answer; any other failure is asked again next time.
  var _subteamCache = Object.create(null);
  async function inboxQueries(token, uid, after) {
    if (uid && !_subteamCache[token]) {
      try {
        var d = await call("usergroups.list", token, { include_users: true, include_disabled: false });
        _subteamCache[token] = ((d && d.usergroups) || []).filter(function (g) {
          return g && g.id && (g.users || []).indexOf(uid) !== -1;
        }).map(function (g) { return "<!subteam^" + g.id + ">"; });
      } catch (e) {
        if (e.refused) _subteamCache[token] = [];
      }
    }
    var mentions = uid ? ["<@" + uid + ">"].concat(_subteamCache[token] || []) : [];
    return ["to:me"].concat(mentions, "from:me").map(function (q) { return q + " after:" + after; });
  }

  // Slack's "after:" takes a date, leaves that date out and reads it in Scott's time zone: start two days early.
  function searchFrom(cutoffMs) {
    return ymd(cutoffMs - 2 * DAY_MS);
  }

  // The messages of one history or replies answer as Bento messages, names and mentions resolved (one at a
  // time: the cache makes repeats free). ``members`` is null for a channel, which has no "to" line.
  async function toRows(messages, meta, cid, rootTs, members, nameOf, uid, run, token) {
    var rows = [];
    var team = members && allTeams().find(function (t) { return t.token === token; });
    for (var i = 0; i < messages.length; i++) {
      var m = messages[i];
      if (!m.ts) continue;
      var name = await nameOf(m.user);
      var text = await resolveMentions(m.text || "", nameOf);
      var avatar = m.user ? await nameOf.avatar(m.user) : "";
      var to = await toLineFor(members, m.user, uid, nameOf);
      giveUpIfStalled(run);
      var row = await replyToMsg(m, meta, cid, rootTs, name, text, uid, avatar, to, nameOf);
      // A thread in a DM or group DM is filed under the whole conversation, so only its link says which thread a
      // reply is in, and a reply to it has to go there (a2910). Slack leaves that link out here.
      if (!row.permalink && team && team.domain && m.thread_ts && m.thread_ts !== m.ts) {
        row.permalink = "https://" + team.domain + ".slack.com/archives/" + cid + "/p" + m.ts.replace(".", "") +
          "?thread_ts=" + m.thread_ts + "&cid=" + cid;
      }
      rows.push(row);
    }
    return rows;
  }

  // Backfill one account (one or more workspace tokens that resolve to the same Bento account).
  // Runs the UNION of search queries (DMs + mentions + subteam mentions + threads he's in), all deduped
  // by ts into one ``seen`` set, ingests the matches, then fetches each distinct channel thread's
  // replies for complete threads + starter. The ``seen`` set IS this account's inbox truth.
  async function backfillAccount(accountId, accountName, tokens, run) {
    var days = await lookbackDays(accountId);
    if (days === null) {
      days = BACKFILL_WINDOW_DAYS;
      run.complete = false; // the lookback may reach further than this search will
    }
    var cutoffMs = days > 0 ? Date.now() - days * DAY_MS : ALL_HISTORY_MS;
    var after = searchFrom(cutoffMs);
    var seen = Object.create(null);     // ts -> 1, dedup across EVERY query.
    var threads = Object.create(null);  // channelId -> { rootTs: 1 } unique CHANNEL threads to complete.
    var convos = Object.create(null);   // channelId -> "dm"|"mpim" — conversations to complete via history.
    var metaCache = Object.create(null); // channelId -> { type, chip }, resolved once.
    // One token suffices: on an Enterprise Grid, search.messages is org-wide (the dry-run showed every
    // workspace token returning the identical set), so paging all of them is pure redundancy.
    var token = tokens[0];
    var nameOf = makeNameResolver(token);
    var membersOf = makeMembersResolver(token, metaCache, run);

    var uid = await myUserId(token);
    var queries = await inboxQueries(token, uid, after);
    // Without his id, or his groups when Slack didn't say, some mention searches are skipped: those went unread.
    if (!uid || !_subteamCache[token]) run.complete = false;

    var matched = 0;
    for (var qi = 0; qi < queries.length; qi++) {
      var qres = await pageSearch(
        token, queries[qi], seen, metaCache, threads, convos, nameOf, uid, membersOf, run);
      matched += qres.matched;
      ingest(accountId, accountName, qres.rows, run.observedAt);
    }

    // Complete each distinct channel thread (adds the starter + any replies search missed).
    var threadCount = 0;
    var chanIds = Object.keys(threads);
    for (var ci = 0; ci < chanIds.length && threadCount < MAX_THREADS; ci++) {
      var tcid = chanIds[ci];
      var tmeta = await channelMeta(metaCache, null, tcid, token, false, run);
      var roots = Object.keys(threads[tcid]);
      for (var ri = 0; ri < roots.length && threadCount < MAX_THREADS; ri++) {
        threadCount++;
        var rr;
        try {
          rr = await call("conversations.replies", token, { channel: tcid, ts: roots[ri], limit: 200 });
        } catch (e) { giveUpIfStalled(run); continue; }
        var rmsgs = (rr && rr.messages) || [];
        ingest(accountId, accountName, await toRows(rmsgs, tmeta, tcid, roots[ri], null, nameOf, uid, run), run.observedAt);
      }
    }

    // Complete each DM / group DM that search touched: search.messages returns ONLY the matched lines
    // (typically just the other party's or Scott's), so the rest of the conversation is missing. Pull the
    // whole window with conversations.history, then any threaded replies (reply_count > 0) with
    // conversations.replies. All of a DM/mpim folds into one Bento conversation (slackThreadId -> cid).
    // Capped by the same MAX_THREADS budget as channel threads so a chatty account can't run away.
    var oldestSec = String(Math.floor(cutoffMs / 1000));
    var convoIds = Object.keys(convos);
    for (var di = 0; di < convoIds.length && threadCount < MAX_THREADS; di++) {
      var dcid = convoIds[di];
      // These ids were collected as dm/mpim during the search pass; dmContext keeps them so even if the
      // cache were cold here they can never be re-typed as a channel.
      var dmeta = await channelMeta(metaCache, null, dcid, token, true, run);
      threadCount++;
      var hr;
      try {
        hr = await call("conversations.history", token,
          { channel: dcid, oldest: oldestSec, limit: 200 });
      } catch (e) {
        giveUpIfStalled(run);
        bump(run, "history_refused"); // whether Grid is blocking history
        continue;
      }
      var hmsgs = (hr && hr.messages) || [];
      bump(run, "history_read");
      // The members of this DM / group DM, resolved once, for the per-message "to" line.
      var dmembers = await membersOf(dcid);
      // A message that started a thread carries reply_count; pull its replies too (also capped).
      var replyRoots = hmsgs.filter(function (hm) { return hm.ts && hm.reply_count > 0; })
        .map(function (hm) { return hm.ts; });
      ingest(accountId, accountName, await toRows(hmsgs, dmeta, dcid, "", dmembers, nameOf, uid, run, token), run.observedAt);
      for (var rk = 0; rk < replyRoots.length && threadCount < MAX_THREADS; rk++) {
        threadCount++;
        var dr;
        try {
          dr = await call("conversations.replies", token,
            { channel: dcid, ts: replyRoots[rk], limit: 200 });
        } catch (e) { giveUpIfStalled(run); continue; }
        var drmsgs = (dr && dr.messages) || [];
        ingest(accountId, accountName, await toRows(drmsgs, dmeta, dcid, replyRoots[rk], dmembers, nameOf, uid, run, token), run.observedAt);
      }
    }

    giveUpIfStalled(run);

    // Fallback sender photos: every Slack user we fetched this pass who has both an email and a photo,
    // handed to the worker to cache and stamp onto matching Gmail senders. No extra Slack call -- this
    // is the users.info data the name resolver already gathered. Fire-and-forget; empty is a no-op.
    var harvested = nameOf.harvest();
    var hs = nameOf.stats();
    // Whether Grid's users.info carries profile.email at all (with_email > 0?).
    Object.assign(run.tally, { people: hs.seen, with_email: hs.withEmail, with_photo: hs.withPhoto });
    postEmailAvatars(harvested);

    // ``seenIds`` (the UNION of all query matches in the window) IS this account's inbox truth, same
    // shape as Gmail's #search/in:inbox page-through: Slack has no external archive, so inbox membership
    // is exactly the DMs, mentions and threads Scott took part in within the window.
    return {
      account: accountId, name: accountName, matched: matched, threads: threadCount,
      seenIds: Object.keys(seen), complete: run.complete, floor: Math.ceil(cutoffMs / 1000)
    };
  }

  // Hand harvested {email, image_url} pairs to the worker, which POSTs them to the loopback server
  // (it holds the host permission). The server caches each and stamps the photo onto that sender's
  // Gmail messages. Never throws; an empty list is a no-op.
  function postEmailAvatars(results) {
    if (!results || !results.length) return;
    try {
      chrome.runtime.sendMessage({ type: "BENTO_EMAIL_AVATARS", results: results },
        function () { void chrome.runtime.lastError; });
    } catch (e) { void e; }
  }

  // Post an account's match set as inbox truth (via the worker, which has the loopback host permission).
  // After a ``complete`` read the server sets exactly those slack rows in-inbox and reconciles the rest
  // out, never resurrecting a thread archived in Bento. A read that was refused or cut short only ADDS:
  // it can't tell "no longer there" from "not read", so it must not take anything out. ``floor`` (epoch
  // seconds) is how far back the search went; nothing older is touched.
  function postSlackInboxTruth(accountId, ids, complete, floor, observedAt) {
    try {
      chrome.runtime.sendMessage({
        type: "BENTO_INBOX_TRUTH",
        source: "slack",
        account: accountId,
        ids: ids,
        complete: complete,
        removals: complete,
        floor: floor,
        // view "inbox": Slack has no external archive, so the match set IS the real inbox (the DMs, mentions
        // and threads Scott took part in within the window). observed_at is the read walk's start (a2985).
        view: "inbox",
        observed_at: observedAt
      }, function () { void chrome.runtime.lastError; });
    } catch (e) { void e; }
  }

  // Kept in the extension's storage, which outlasts the page: that a full read is under way (still there when
  // a page loads means the last page went away in the middle of one), when one last started by itself, and
  // the conversations Bento has just sent to.
  var OWED_KEY = "bentoSlackHistoryOwed";
  var STARTED_KEY = "bentoSlackBackfillAt";
  var SENT_KEYS = "bentoSlackSent"; // how their keys begin: one entry for each send, written by the worker
  var LOAD_SETTLE_MS = 10000;
  var RETRY_MS = 60000;
  var MAX_RETRIES = 3; // in a row; after that the next alarm asks again

  // One full read at a time. The alarm, a Re-sync and the page's own catch-up can all ask at once, and a
  // request during a read is served by it. Across tabs the browser's lock decides, and lets go of it by
  // itself when a page goes away: a tab that doesn't get it leaves the read to the one that has it.
  var _running = null;
  var _retries = 0;
  function backfill(resumed) {
    if (!_running) {
      _running = navigator.locks.request("bento-slack-history", { ifAvailable: true }, async function (lock) {
        if (!lock) return false;
        await chrome.storage.local.set({ [OWED_KEY]: true });
        reportDiag({ slack_backfill_start: 1, resumed: resumed === true });
        var spent = stopwatch();
        var stalled = false; // Slack stopped answering, so the read is still owed
        try {
          await runBackfill(spent);
        } catch (err) {
          stalled = err.timedOut === true;
          console.warn("Bento: Slack backfill failed", err); // stays in the tab; the diag carries no text
          reportDiag(Object.assign({ slack_backfill: 1, ok: false, timed_out: stalled }, spent()));
        }
        if (!stalled) await chrome.storage.local.remove(OWED_KEY);
        return stalled;
      }).catch(function (err) {
        console.warn("Bento: Slack backfill could not start", err);
        return false;
      }).then(function (stalled) {
        _running = null;
        _retries = stalled && _retries < MAX_RETRIES ? _retries + 1 : 0;
        if (_retries) wait(RETRY_MS).then(retryOwed);
      });
    }
    return _running;
  }

  // The read that stalled, again, unless another has been through since.
  async function retryOwed() {
    if ((await chrome.storage.local.get(OWED_KEY))[OWED_KEY]) backfill(true);
  }

  // Group signed-in workspaces by resolved Bento account, then backfill each account once.
  async function runBackfill(spent) {
    var before = timeouts;
    // The whole backfill is ONE walk, so every row and truth it posts carries this one start time as
    // observed_at (a2985) -- taken before the first search request below, not at each POST.
    var observedAt = window.Bento.observedAt(Date.now());
    var teams = allTeams().filter(function (t) { return !!t.token; });
    var accounts = Object.create(null); // id -> { name, tokens:[] }
    for (var i = 0; i < teams.length; i++) {
      var acct = await accountFor(teams[i]);
      giveUpIfStalled({ timeouts: before });
      if (!accounts[acct.id]) accounts[acct.id] = { name: accountLabel(acct), tokens: [] };
      accounts[acct.id].tokens.push(teams[i].token);
    }
    var truths = [];
    var ids = Object.keys(accounts);
    for (var a = 0; a < ids.length; a++) {
      var run = { complete: true, tally: {}, timeouts: before, observedAt: observedAt };
      var r = await backfillAccount(ids[a], accounts[ids[a]].name, accounts[ids[a]].tokens, run);
      // Post a truth for every processed account, even one with no matches, so messages that
      // have left the window are reconciled out of an account that is now empty.
      truths.push({ account: r.account, ids: r.seenIds || [], complete: r.complete, floor: r.floor,
        observedAt: run.observedAt });
      // One line per account, counts only.
      reportDiag(Object.assign({ slack_backfill: 1, ok: true, accounts: ids.length, matched: r.matched,
        threads: r.threads, complete: r.complete }, spent(), run.tally));
    }
    // Let the per-page ingest POSTs land first (they're fire-and-forget through the worker), then set
    // inbox truth. A row that ingests after this still gets picked up on the next run -- the backfill
    // is idempotent and re-runs each sweep.
    await wait(INGEST_SETTLE_MS);
    truths.forEach(function (t) { postSlackInboxTruth(t.account, t.ids, t.complete, t.floor, t.observedAt); });
  }

  // ---- The light read -------------------------------------------------------
  // Every five minutes and after each send: the newest page of each search, and the conversations just sent
  // to (search takes a while to list a new message). It only ever adds. What the searches list goes into the
  // inbox by the full read's own rule, and Bento leaves out a conversation Scott archived unless this is newer.
  var SENT_KEEP_MS = 3600000;     // a send not read back within the hour is left to the full read
  var SENT_REPLIES_MS = DAY_MS;   // how much of a long channel thread to read back
  var _kits = Object.create(null); // account id -> what earlier light reads learned: names, conversations

  // Each with the ``key`` it is stored under. Those no longer looked for are cleared away.
  async function sentConversations() {
    var keys = (await chrome.storage.local.getKeys()).filter(function (key) { return key.indexOf(SENT_KEYS) === 0; });
    if (!keys.length) return [];
    var all = await chrome.storage.local.get(keys);
    var isDue = function (key) { return Date.now() - all[key].at < SENT_KEEP_MS; };
    var old = keys.filter(function (key) { return !isDue(key); });
    if (old.length) await chrome.storage.local.remove(old);
    return keys.filter(isDue).map(function (key) { return Object.assign({ key: key }, all[key]); });
  }

  function kitFor(accountId, token) {
    if (!_kits[accountId]) {
      var meta = Object.create(null);
      _kits[accountId] = { meta: meta, readTo: Object.create(null), nameOf: makeNameResolver(token), membersOf: makeMembersResolver(token, meta, null) };
    }
    return _kits[accountId];
  }

  // Read the latest of one conversation, for what the searches don't show. ``sent.root`` is a thread's first message, ""
  // for a whole DM or group DM; ``sent.dm`` says a thread is in one of those. Resolves whether it could be read.
  async function readBack(sent, accountId, accountName, token, uid, kit, run) {
    var inDm = !sent.root || sent.dm === true;
    var meta = await channelMeta(kit.meta, null, sent.cid, token, inDm, run);
    if (!meta.type) { bump(run, "unfiled"); return false; }
    var answer = sent.root
      ? await call("conversations.replies", token, { channel: sent.cid, ts: sent.root, limit: 200,
        oldest: Math.floor((Date.now() - SENT_REPLIES_MS) / 1000) })
      : await call("conversations.history", token, { channel: sent.cid, limit: LIGHT_PAGE });
    var members = inDm ? await kit.membersOf(sent.cid) : null;
    ingest(accountId, accountName,
      await toRows(answer.messages || [], meta, sent.cid, sent.root || "", members, kit.nameOf, uid, run, token),
      run.observedAt);
    return true;
  }

  // The DMs and group DMs in ``rows`` with something said in the last hour that this page hasn't read back: the
  // newest line of each, { cid, ts }. Search lists a message without always saying that it has a file.
  function justSaid(rows, readTo) {
    var newest = Object.create(null);
    rows.forEach(function (row) {
      if (row.chip !== "DM" && row.chip !== "Group DM") return;
      if (row.ts * 1000 < Date.now() - SENT_KEEP_MS || row.ts <= (readTo[row.source_thread_id] || 0)) return;
      newest[row.source_thread_id] = Math.max(row.ts, newest[row.source_thread_id] || 0);
    });
    return Object.keys(newest).map(function (cid) { return { cid: cid, ts: newest[cid] }; });
  }

  async function lightRead(spent) {
    var teams = allTeams().filter(function (t) { return !!t.token; });
    var done = Object.create(null);
    // The light read is one walk too: its rows and truths share this start as observed_at (a2985).
    var run = { light: true, complete: true, tally: {}, timeouts: timeouts, observedAt: window.Bento.observedAt(Date.now()) };
    var matched = 0;
    var truths = [];
    for (var i = 0; i < teams.length; i++) {
      var token = teams[i].token;
      var acct = await accountFor(teams[i]);
      giveUpIfStalled(run);
      if (acct.guess || done[acct.id]) continue; // one token reads a whole grid
      done[acct.id] = true;
      var name = accountLabel(acct);
      var kit = kitFor(acct.id, token);
      var uid = await myUserId(token);
      var sent = (await sentConversations()).filter(function (s) { return s.account === acct.id; });
      for (var c = 0; c < sent.length; c++) {
        try {
          if (!await readBack(sent[c], acct.id, name, token, uid, kit, run)) continue; // listed for the next one too
          bump(run, "sent_read");
          await chrome.storage.local.remove(sent[c].key);
        } catch (e) { giveUpIfStalled(run); bump(run, "sent_failed"); } // it stays listed for the next light read
      }
      var days = await lookbackDays(acct.id);
      if (days === null) days = BACKFILL_WINDOW_DAYS;
      var cutoffMs = days > 0 ? Date.now() - days * DAY_MS : ALL_HISTORY_MS;
      var seen = Object.create(null);
      var said = [];
      var queries = await inboxQueries(token, uid, searchFrom(cutoffMs));
      for (var q = 0; q < queries.length; q++) {
        var lres = await pageSearch(token, queries[q], seen, kit.meta, {}, {}, kit.nameOf, uid, kit.membersOf, run);
        matched += lres.matched;
        ingest(acct.id, name, lres.rows, run.observedAt);
        said = said.concat(lres.rows);
      }
      var fresh = justSaid(said, kit.readTo);
      for (var f = 0; f < fresh.length; f++) {
        try {
          if (await readBack(fresh[f], acct.id, name, token, uid, kit, run)) kit.readTo[fresh[f].cid] = fresh[f].ts;
          bump(run, "fresh_read");
        } catch (e) { giveUpIfStalled(run); bump(run, "fresh_failed"); }
      }
      truths.push({ account: acct.id, ids: Object.keys(seen), floor: Math.ceil(cutoffMs / 1000),
        observedAt: run.observedAt });
    }
    await wait(INGEST_SETTLE_MS);
    truths.forEach(function (t) { postSlackInboxTruth(t.account, t.ids, false, t.floor, t.observedAt); });
    reportDiag(Object.assign({ slack_light: 1, ok: true, matched: matched }, spent(), run.tally));
  }

  // One light read at a time. A send during one may have come too late for it, so it is followed by another.
  var _light = null;
  var _lightAgain = false;
  function freshen() {
    if (_light) {
      _lightAgain = true;
      return _light;
    }
    var before = hiccups;
    var spent = stopwatch();
    _light = lightRead(spent).catch(function (err) {
      console.warn("Bento: Slack light read failed", err); // stays in the tab; the diag carries no text
      reportDiag(Object.assign({ slack_light: 1, ok: false, timed_out: err.timedOut === true }, spent()));
    }).then(function () {
      _light = null;
      if (hiccups !== before) _kits = Object.create(null); // a name that couldn't be fetched isn't a blank one
      if (!_lightAgain) return null;
      _lightAgain = false;
      return freshen();
    });
    return _light;
  }

  // ---- What the page has just drawn ------------------------------------------
  // The page shows a message as it is said, but not which files it has nor, on a line grouped under the one above it,
  // who wrote it. So its conversation is read from Slack there and then, not at the next light read (a2922).
  var _arrivals = Object.create(null); // thread root, or conversation id -> the newest { cid, root, dm, ts } to read for
  var _arriving = null;
  function arrived(places) {
    places.forEach(function (place) {
      var key = place.root || place.cid;
      if (place.ts * 1000 < Date.now() - SENT_KEEP_MS) return; // history, which the full read has
      if (!_arrivals[key] || _arrivals[key].ts < place.ts) _arrivals[key] = place;
    });
    if (!_arriving && Object.keys(_arrivals).length) {
      _arriving = readArrivals().catch(function (err) {
        console.warn("Bento: reading a new Slack message failed", err); // the next light read has it
      }).then(function () { _arriving = null; });
    }
    return _arriving;
  }

  async function readArrivals() {
    var team = signedInTeams()[0]; // the workspace open in this page
    var acct = team && await accountFor(team);
    if (!acct || acct.guess) return;
    // Reading the conversation a new message just arrived in is its own small walk; its ingest carries this
    // start as observed_at (a2985). readArrivals posts no inbox truth, only rows.
    var run = { light: true, tally: {}, timeouts: timeouts, observedAt: window.Bento.observedAt(Date.now()) };
    var uid = await myUserId(team.token);
    for (var keys; (keys = Object.keys(_arrivals)).length;) {
      var place = _arrivals[keys[0]];
      delete _arrivals[keys[0]];
      var kit = kitFor(acct.id, team.token);
      if (place.ts <= (kit.readTo[keys[0]] || 0)) continue;
      try {
        if (await readBack(place, acct.id, accountLabel(acct), team.token, uid, kit, run)) kit.readTo[keys[0]] = place.ts;
      } catch (e) { giveUpIfStalled(run); bump(run, "arrived_failed"); }
      bump(run, "arrived_read");
    }
    reportDiag(Object.assign({ slack_arrived: 1 }, run.tally));
  }

  var BACKFILL_THROTTLE_MS = 2 * 3600 * 1000; // at most one auto-backfill every 2h per browser.

  // What a page that has just loaded owes: the conversations sent to but not read back, and the full read the
  // last page didn't get to finish. Failing that, a full read if none has started by itself lately.
  async function catchUp() {
    if ((await sentConversations()).length) freshen();
    var got = await chrome.storage.local.get([OWED_KEY, STARTED_KEY]);
    var owed = got[OWED_KEY] === true;
    if (!owed && Date.now() - (got[STARTED_KEY] || 0) < BACKFILL_THROTTLE_MS) return;
    await chrome.storage.local.set({ [STARTED_KEY]: Date.now() });
    backfill(owed);
  }

  // The worker asks for a full read (its own half-hourly one, or a Re-sync) or a light one.
  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || (message.type !== "BENTO_SLACK_BACKFILL" && message.type !== "BENTO_SLACK_LIGHT")) return;
    if (message.type === "BENTO_SLACK_LIGHT") freshen();
    else backfill();
    try { sendResponse({ ok: true }); } catch (e) { void e; }
    return false;
  });

  // (Gmail sender photos are harvested from users.info during the backfill -- see postEmailAvatars.
  // users.lookupByEmail is refused for our web-client token type on Grid, so it is not used.)

  // A process-wide name resolver (its own users.info cache), so the DOM scraper (slack-content.js,
  // same content-script world) can resolve "<@U…>" mentions too -- a Slack bot message that renders
  // raw ids in the DOM gets the same @name treatment as the backfill. Uses the current workspace's
  // token; "" token -> mentions fall back to "@<id>".
  var _sharedNameOf = null;
  function sharedNameOf() {
    if (!_sharedNameOf) {
      var withTok = allTeams().filter(function (t) { return !!t.token; });
      _sharedNameOf = makeNameResolver(withTok.length ? withTok[0].token : "");
    }
    return _sharedNameOf;
  }

  // Platform phrase search (B9): run the account's OWN Slack search for Scott's EXACT phrase (quoted, embedded
  // quotes stripped) and hand the matches back as ingest rows -- how Bento reaches messages older than the
  // backfill window. Grid-aware like the backfill: one token reads a whole grid, so only the workspaces that
  // resolve to ``account`` are searched and a message matched twice is produced once (shared ``seen``).
  // Read-only (search.messages); the token never leaves. Returns { rows, truncated }: truncated when the paged
  // search stopped short (run.complete went false at MAX_SEARCH_PAGES or a refusal), or a workspace failed, so
  // the worker says "capped" not a clean no-match. The caller (slack-content) answers empty on a throw.
  async function search(query, account) {
    var phrase = String(query || "").replace(/"/g, "").trim();
    if (!phrase) return { rows: [], truncated: false };
    var teams = allTeams().filter(function (t) { return !!t.token; });
    if (!teams.length) return { rows: [], truncated: false };
    var run = { complete: true, tally: {}, timeouts: timeouts };
    var seen = Object.create(null);
    var meta = Object.create(null);
    var done = Object.create(null);
    var rows = [];
    for (var i = 0; i < teams.length; i++) {
      var token = teams[i].token;
      var acct = await accountFor(teams[i]);
      if (acct.guess) { run.complete = false; continue; } // couldn't place this workspace: not a clean no-match
      if (account && acct.id !== account) continue;        // another account's workspace: not this search's tab
      if (done[acct.id]) continue;                         // one token already read this (grid) account
      done[acct.id] = true;
      var uid = await myUserId(token);
      var nameOf = makeNameResolver(token);
      var membersOf = makeMembersResolver(token, meta, run);
      // threads/convos are thrown away ({}): a phrase search wants the matching messages, not whole threads
      // completed back (that is the inbox backfill's job, and it would multiply the read).
      var res = await pageSearch(token, '"' + phrase + '"', seen, meta, {}, {}, nameOf, uid, membersOf, run);
      for (var r = 0; r < res.rows.length; r++) rows.push(res.rows[r]);
    }
    return { rows: rows, truncated: !run.complete };
  }

  window.BentoSlackApi = {
    startedWith: window.Bento,
    probe: probe, dryRun: dryRun, backfill: backfill, freshen: freshen, arrived: arrived, call: call, allTeams: allTeams, search: search,
    // Whether a read is under way in this page, which taking the page elsewhere would cut off.
    reading: function () { return !!(_running || _light || _arriving); },
    // What this page has settled about a conversation: its { type, chip }, or null when it hasn't yet.
    known: function (cid) { return _known[cid] || null; },
    settleType: settleType,
    setConversationOpen: inOrder(setConversationOpen),
    findPeople: findPeople,
    openDm: inOrder(openDm),
    hasDraft: hasDraft,
    react: inOrder(setReaction),
    mark: inOrder(setReadMark),
    // Resolve "<@U…>"/"<@U…|handle>" id-mentions in arbitrary text to "@DisplayName". Returns a
    // Promise<string>; never rejects (unresolved ids fall back to "@<id>").
    resolveMentionsInText: function (text) { return resolveMentions(text, sharedNameOf()); }
  };

  // Once per page load (never in a sweep tab), after the client has settled: a load marker, and whatever
  // reading the page before this one left undone. (The dry-run is kept on BentoSlackApi.dryRun for manual diagnostics.)
  if (!/[?&]bentosweep=1/.test(window.location.search || "")) {
    reportDiag({ slack_api_loaded: 1, host: window.location.host });
    wait(LOAD_SETTLE_MS).then(catchUp).catch(function (err) { console.warn("Bento: Slack catch-up failed", err); });
  }
})();
