// slack-api.js — Slack web-API backfill for Bento. Runs in the content-script world on app.slack.com,
// listed before slack-content.js. The DOM scrape only sees what Slack has rendered; this reaches the
// older DMs, group DMs and threads the client hasn't drawn, using YOUR OWN logged-in session.
//
// Security (enforced here in code, per the project principle):
//  - Your Slack token (xoxc), read from the web client's own localStorage, stays in this closure's
//    memory. It is NEVER sent to Bento, written to storage, or logged -- not even in a diag.
//  - Only READ-ONLY methods are callable (ALLOWED below). The wrapper refuses anything else, so a bug
//    can never post, react, or modify. Sending stays on the explicit composer path in slack-content.js.
//  - Calls are SAME-ORIGIN to app.slack.com with credentials:'include', so the session cookie rides
//    along exactly as it does for the page's own API calls. Rate-limited to stay within Slack's tiers.
//
// This file backfills Slack history read-only: it validates the above plumbing (token present, endpoint
// reachable, write methods refused), then completes channel threads (conversations.replies) and DM /
// group-DM history (conversations.history) within the sync window. It reports counts only -- never the
// token or any message content -- to /api/diag.

(function () {
  "use strict";
  if (window.BentoSlackApi) return;

  // The ONLY methods the wrapper will call. Everything else -- every write -- is refused.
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
    "emoji.list": 1,
    "team.info": 1,
    "auth.test": 1,
    "usergroups.list": 1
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

  var lastCall = 0;
  function wait(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  // One rate-limited, read-only, same-origin Slack API call. ``token`` stays local to the caller and
  // this function; it is placed only in the request body to app.slack.com, never anywhere else.
  async function call(method, token, params) {
    if (!Object.prototype.hasOwnProperty.call(ALLOWED, method)) {
      throw new Error("Bento: refused non-allowlisted Slack method " + method);
    }
    if (!token) throw new Error("Bento: no Slack token");
    var gap = RATE_MS - (Date.now() - lastCall);
    if (gap > 0) await wait(gap);
    lastCall = Date.now();
    var body = new URLSearchParams();
    body.set("token", token);
    var p = params || {};
    Object.keys(p).forEach(function (k) {
      if (p[k] != null) body.set(k, String(p[k]));
    });
    var res = await fetch("/api/" + method, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body: body.toString()
    });
    if (res.status === 429) {
      var retry = parseInt(res.headers.get("retry-after") || "5", 10);
      await wait((retry + 1) * 1000);
      return call(method, token, params);
    }
    if (!res.ok) throw new Error("Bento: Slack " + method + " HTTP " + res.status);
    var payload = await res.json();
    if (!payload.ok) throw new Error("Bento: Slack " + method + ": " + (payload.error || "unknown"));
    return payload;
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

  var BACKFILL_WINDOW_DAYS = 14; // Prime: bound search to the account's window, 14 days by default.

  // A workspace's Bento account id: the Enterprise Grid ORG id (E…) when the token belongs to a grid,
  // so Red Hat's three workspaces fold into one "Red Hat Slack" account; otherwise the standalone
  // team id (T…), so a personal workspace like fatherlinux stays its own account. The org id comes
  // from team.info (enterprise.id / enterprise_id); falls back to the team id when not a grid.
  async function accountFor(team) {
    try {
      var ti = await call("team.info", team.token, {});
      var t = ti && ti.team;
      var ent = t && (t.enterprise_id || (t.enterprise && t.enterprise.id));
      var entName = t && (t.enterprise_name || (t.enterprise && t.enterprise.name));
      return { id: ent || team.id, name: entName || team.name || team.id, grid: !!ent };
    } catch (e) {
      return { id: team.id, name: team.name || team.id, grid: false };
    }
  }

  // DRY RUN (no ingest yet): for every signed-in workspace, resolve its Bento account (grid org id vs
  // standalone team id) and count "to:me" messages in the window, so we can confirm the 3 Red Hat
  // workspaces fold into one E… account, spot a separate personal (fatherlinux/T…) workspace, and size
  // the backfill -- all before writing a row. Counts and ids only; never message text or the token.
  async function dryRun(cutoffMs) {
    var floor = cutoffMs || (Date.now() - BACKFILL_WINDOW_DAYS * 86400000);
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
  var SEARCH_PAGE = 100;      // search.messages max count per page.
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
  // "dm" (1:1), "mpim" (group DM), or "channel" (public/private). Slack's flags win; absent them, the
  // channel-id prefix decides: D… = DM, G… = legacy group DM, C… = channel.
  function slackChannelType(chan, cid) {
    if (chan) {
      if (chan.is_im) return "dm";
      if (chan.is_mpim) return "mpim";
      // On Enterprise Grid a group DM's id is C-prefixed (like a channel), but its name is the
      // canonical "mpdm-a--b--c-1" -- catch that before the is_channel flag, which Grid also sets.
      if ((chan.name || "").indexOf("mpdm-") === 0) return "mpim";
      if (chan.is_channel || chan.is_group || chan.is_private) return "channel";
    }
    var id = String(cid || (chan && chan.id) || "");
    if (id.charAt(0) === "D") return "dm";
    if (id.charAt(0) === "G") return "mpim";
    return "channel";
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

  // Conversation id -> "dm" | "mpim" | "channel", as last settled by channelMeta in this page.
  var _knownTypes = Object.create(null);

  // Resolve a channel's {type, chip} once and cache it. ``chip`` is the conversation DESCRIPTOR shown
  // on the row: "#channel" for a channel, "DM" for a 1:1, "Group DM" for an mpim. The row's title and
  // participants carry the actual names, so the chip needs no name lookup (sync, no extra API calls).
  async function channelMeta(cache, chan, cid, token, dmContext, run) {
    var id = String(cid || (chan && chan.id) || "");
    if (cache[id] !== undefined) return cache[id];
    var resolved = chan;
    var source;
    // A dm/mpim SIGNAL on the object (is_im, is_mpim, or the Grid "mpdm-" name) settles the type, and a
    // channel's real (non-mpdm) name lets us build the chip with no call. A BARE is_channel/is_group/
    // is_private flag does NOT settle it: on Enterprise Grid a group DM (mpim) also carries is_channel
    // and a C-prefixed id, and its only distinguishing mark is the "mpdm-" name, which the search-match
    // object often omits. So we never trust is_channel alone to mean "channel" -- absent a dm/mpim signal
    // or a name, we fall through to the authoritative conversations.info lookup. (The old gate skipped it
    // whenever ANY flag was set, so a Grid mpim with only is_channel was typed "channel" and split into
    // per-ts threads.)
    var dmSignal = !!chan && (chan.is_im || chan.is_mpim || (chan.name || "").indexOf("mpdm-") === 0);
    var haveName = !!(chan && chan.name);
    if (dmSignal || haveName) {
      source = "flags";
    } else if (id && token) {
      try {
        var info = await call("conversations.info", token, { channel: id });
        if (info && info.channel) { resolved = info.channel; source = "conversations.info"; }
        else { source = "conversations.info-empty"; }
      } catch (e) {
        void e; // fall back to the id-prefix heuristic / dm-context backstop; call() logs the failure
        source = "conversations.info-error";
      }
    } else {
      source = "id-prefix";
    }
    var type = slackChannelType(resolved, id);
    // A DM/group-DM context (a "to:me" search match, or completion of a conversation already typed
    // dm/mpim) can NEVER be a channel -- "to:me" matches only DMs and group DMs. So if typing still lands
    // on "channel" (Grid hid the mpim signal AND conversations.info was refused or nameless), it is a
    // group DM, not a channel. This is the backstop that guarantees an mpim never falls back to "channel"
    // and never splits into per-ts channel threads.
    if (dmContext && type === "channel") { type = "mpim"; source = source + "+dm-context"; }
    var chip;
    if (type === "dm") {
      chip = "DM";
    } else if (type === "mpim") {
      chip = "Group DM";
    } else {
      var cn = (resolved && resolved.name) || "";
      chip = cn ? "#" + cn : "#channel";
    }
    // name/peer feed the "to" line: a Grid group DM's "mpdm-" name lists its members' handles, and a
    // 1:1 DM's ``user`` is the other party (Grid refuses conversations.members for our token).
    cache[id] = {
      type: type, chip: chip,
      name: (resolved && resolved.name) || "",
      peer: (resolved && resolved.user) || ""
    };
    // Remembered beyond this run for the DOM scrape, which can't tell a Grid group DM from a channel.
    _knownTypes[id] = type;
    // Once per conversation (the cache gates this body): the type assigned and where it came from. This
    // is how a misclassified group DM shows on live.
    bump(run, "type_" + type);
    bump(run, "typed_by_" + source);
    return cache[id];
  }

  // The Slack API carries reactions on a message as [{name, count, users}]. Map to Bento's
  // [{emoji: ":name:", count}] -- the server demojizes the shortcode to Unicode on ingest, and
  // keeps a workspace's custom emoji as the literal ":name:". [] when there are none.
  function mapSlackReactions(m) {
    var r = m && m.reactions;
    if (!r || !r.length) return [];
    var out = [];
    for (var i = 0; i < r.length; i++) {
      if (!r[i] || !r[i].name) continue;
      out.push({ emoji: ":" + r[i].name + ":", count: r[i].count || 1 });
    }
    return out;
  }

  // A search.messages match -> a Bento message. ``meta`` is the channel's {type, chip}; ``cid`` its id;
  // ``textBody`` has had id-mentions resolved by the caller. Grouping follows the conversation (see
  // slackThreadId); the per-message subject is its own first line (the ROW title comes from the thread
  // root, server-side); the chip is the conversation descriptor.
  function searchMatchToMsg(m, meta, cid, name, textBody, selfId, avatarUrl, toLine) {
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
      reactions: mapSlackReactions(m),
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
  function replyToMsg(m, meta, cid, rootTs, name, textBody, selfId, avatarUrl, toLine) {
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
      reactions: mapSlackReactions(m),
      // conversations.replies rarely carries a permalink; "" preserves any the root search match set.
      permalink: m.permalink || "",
      // Sender's profile photo (image_72); Bento caches/serves it, "" falls back to an initial.
      avatar_url: avatarUrl || ""
    };
    var n = parseFloat(ts);
    if (isFinite(n)) msg.ts = n;
    return msg;
  }

  function ingest(accountId, accountName, messages) {
    if (!messages.length) return;
    try {
      chrome.runtime.sendMessage({
        type: "BENTO_BATCH",
        source: "slack",
        account: accountId,
        account_name: accountName,
        messages: messages,
        labels: [],
        view: "",          // history, not an inbox view: never reconciles anything away.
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
          // agree with the DOM scrape instead of showing a handle ("rhenshal") beside a real name
          // ("Rich Henshall") for the same person. Fall back to the handle only when no real name.
          name: (prof && prof.real_name) || (u && u.real_name) ||
            (prof && prof.display_name) || (u && u.name) || "",
          // The handle ("mthacker"): a Grid group DM's members are known only by the handles in its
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

  // The handles in a Grid group DM's canonical name: "mpdm-rhenshal--mthacker--smccarty-1" ->
  // ["rhenshal", "mthacker", "smccarty"]. [] for any other name.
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
  async function myUserId(token) {
    if (_uidCache[token] !== undefined) return _uidCache[token];
    var uid = "";
    try {
      var d = await call("auth.test", token, {});
      uid = (d && d.user_id) || "";
    } catch (e) { void e; }
    if (uid) _uidCache[token] = uid; // a failed lookup is asked again next run, not remembered
    return uid;
  }

  // The subteam (user group) ids Scott belongs to, so a "<!subteam^S…>" mention of one of his groups
  // counts as a mention of him. usergroups.list(include_users) may be restricted on Enterprise Grid;
  // best-effort -> [] on failure. Cached per token.
  var _subteamCache = Object.create(null);
  async function mySubteams(token, uid) {
    if (!uid) return [];
    if (_subteamCache[token] !== undefined) return _subteamCache[token];
    var out = [];
    try {
      var d = await call("usergroups.list", token, { include_users: true, include_disabled: false });
      var groups = (d && d.usergroups) || [];
      for (var i = 0; i < groups.length; i++) {
        var g = groups[i];
        var users = (g && g.users) || [];
        if (g && g.id && users.indexOf(uid) !== -1) out.push(g.id);
      }
    } catch (e) { void e; }
    _subteamCache[token] = out;
    return out;
  }

  // Page through ONE search query, folding every new match into the shared ``seen`` dedup set, ingesting
  // per page, and collecting CHANNEL threads AND DM/mpim conversations to complete later. Returns how
  // many NEW messages it added. ``seen``/``metaCache``/``threads``/``convos`` are shared across every
  // query of a backfill so a message matched by two queries (e.g. a DM that is also a mention) ingests,
  // and counts toward truth, exactly once.
  async function pageSearch(token, query, accountId, accountName, seen, metaCache, threads, convos, nameOf, selfId, membersOf, run) {
    var matched = 0;
    var more = true;
    // "to:me" returns ONLY DMs and group DMs, never channel messages, so every match of this query is a
    // dm/mpim by definition -- the classifier's backstop against a Grid mpim typing as a channel.
    var dmContext = /(^|\s)to:me(\s|$)/.test(String(query || ""));
    for (var page = 1; page <= MAX_SEARCH_PAGES; page++) {
      var sr;
      try {
        sr = await call("search.messages", token, {
          query: query, count: SEARCH_PAGE, page: page, sort: "timestamp", sort_dir: "desc"
        });
      } catch (e) { bump(run, "search_failed"); break; } // still ``more``: this read is not the whole inbox
      var mm = (sr && sr.messages && sr.messages.matches) || [];
      if (!mm.length) { more = false; break; }
      var batch = [];
      for (var i = 0; i < mm.length; i++) {
        var m = mm[i];
        if (!m.ts || seen[m.ts]) continue;
        seen[m.ts] = 1;
        matched++;
        var chan = m.channel || null;
        var cid = (chan && chan.id) || "";
        var meta = await channelMeta(metaCache, chan, cid, token, dmContext, run);
        var text = await resolveMentions(m.text || "", nameOf);
        // Resolve the sender name the SAME way as the conversations.history/replies paths (users.info
        // via nameOf), so a message that arrives by both search and history carries one name.
        var nm = m.user ? await nameOf(m.user) : (m.username || "");
        var av = m.user ? await nameOf.avatar(m.user) : "";
        // DMs and group DMs carry a "to" line (who else is in the conversation); channels don't.
        var toLine = (cid && (meta.type === "dm" || meta.type === "mpim"))
          ? await toLineFor(await membersOf(cid), m.user, selfId, nameOf) : "";
        batch.push(searchMatchToMsg(m, meta, cid, nm, text, selfId, av, toLine));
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
      ingest(accountId, accountName, batch);
      var pages = (sr.messages.paging && sr.messages.paging.pages) || page;
      if (page >= pages) { more = false; break; }
    }
    // Stopped by a refusal or by MAX_SEARCH_PAGES: what was not read must not be taken for "gone".
    if (more) run.complete = false;
    return matched;
  }

  // Backfill one account (one or more workspace tokens that resolve to the same Bento account).
  // Runs the UNION of search queries (DMs + mentions + subteam mentions + threads he's in), all deduped
  // by ts into one ``seen`` set, ingests the matches, then fetches each distinct channel thread's
  // replies for complete threads + starter. The ``seen`` set IS this account's inbox truth.
  async function backfillAccount(accountId, accountName, tokens, cutoffMs, run) {
    var after = ymd(cutoffMs || (Date.now() - BACKFILL_WINDOW_DAYS * 86400000));
    var seen = Object.create(null);     // ts -> 1, dedup across EVERY query.
    var threads = Object.create(null);  // channelId -> { rootTs: 1 } unique CHANNEL threads to complete.
    var convos = Object.create(null);   // channelId -> "dm"|"mpim" — conversations to complete via history.
    var metaCache = Object.create(null); // channelId -> { type, chip }, resolved once.
    // One token suffices: on an Enterprise Grid, search.messages is org-wide (the dry-run showed every
    // workspace token returning the identical set), so paging all of them is pure redundancy.
    var token = tokens[0];
    var nameOf = makeNameResolver(token);
    var membersOf = makeMembersResolver(token, metaCache, run);

    // The query union, all bounded by the window:
    //  - "to:me": DMs and group DMs addressed to him.
    //  - "<@Uself>": channel messages that @-mention him directly.
    //  - "<!subteam^S…>": channel messages that @-mention a user group he's in.
    //  - "from:me": messages he sent -- channel ones get their whole thread pulled (conversations.replies
    //    below), so a thread he replied in shows as one conversation with a #channel chip.
    var queries = ["to:me after:" + after];
    var uid = await myUserId(token);
    if (uid) {
      queries.push("<@" + uid + "> after:" + after);
      var subteams = await mySubteams(token, uid);
      for (var s = 0; s < subteams.length; s++) {
        queries.push("<!subteam^" + subteams[s] + "> after:" + after);
      }
    } else {
      run.complete = false; // without his id the mention searches are skipped, so mentions went unread
    }
    queries.push("from:me after:" + after);

    var matched = 0;
    for (var qi = 0; qi < queries.length; qi++) {
      matched += await pageSearch(
        token, queries[qi], accountId, accountName, seen, metaCache, threads, convos, nameOf, uid,
        membersOf, run);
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
        } catch (e) { continue; }
        var rmsgs = (rr && rr.messages) || [];
        // Resolve names + mentions sequentially (the cache makes repeats free), then ingest the thread.
        var resolved = [];
        for (var j = 0; j < rmsgs.length; j++) {
          if (!rmsgs[j].ts) continue;
          var nm = await nameOf(rmsgs[j].user);
          var rtext = await resolveMentions(rmsgs[j].text || "", nameOf);
          var rav = rmsgs[j].user ? await nameOf.avatar(rmsgs[j].user) : "";
          resolved.push(replyToMsg(rmsgs[j], tmeta, tcid, roots[ri], nm, rtext, uid, rav));
        }
        ingest(accountId, accountName, resolved);
      }
    }

    // Complete each DM / group DM that search touched: search.messages returns ONLY the matched lines
    // (typically just the other party's or Scott's), so the rest of the conversation is missing. Pull the
    // whole window with conversations.history, then any threaded replies (reply_count > 0) with
    // conversations.replies. All of a DM/mpim folds into one Bento conversation (slackThreadId -> cid).
    // Capped by the same MAX_THREADS budget as channel threads so a chatty account can't run away.
    var oldestSec = String(Math.floor((cutoffMs || (Date.now() - BACKFILL_WINDOW_DAYS * 86400000)) / 1000));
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
        bump(run, "history_refused"); // whether Grid is blocking history
        continue;
      }
      var hmsgs = (hr && hr.messages) || [];
      bump(run, "history_read");
      // The members of this DM / group DM, resolved once, for the per-message "to" line.
      var dmembers = await membersOf(dcid);
      var hresolved = [];
      var replyRoots = [];
      for (var hj = 0; hj < hmsgs.length; hj++) {
        var hm = hmsgs[hj];
        if (!hm.ts) continue;
        var hnm = await nameOf(hm.user);
        var htext = await resolveMentions(hm.text || "", nameOf);
        var hav = hm.user ? await nameOf.avatar(hm.user) : "";
        var hto = await toLineFor(dmembers, hm.user, uid, nameOf);
        hresolved.push(replyToMsg(hm, dmeta, dcid, "", hnm, htext, uid, hav, hto));
        // A message that started a thread carries reply_count; pull its replies too (also capped).
        if (hm.reply_count && hm.reply_count > 0) replyRoots.push(hm.ts);
      }
      ingest(accountId, accountName, hresolved);
      for (var rk = 0; rk < replyRoots.length && threadCount < MAX_THREADS; rk++) {
        threadCount++;
        var dr;
        try {
          dr = await call("conversations.replies", token,
            { channel: dcid, ts: replyRoots[rk], limit: 200 });
        } catch (e) { continue; }
        var drmsgs = (dr && dr.messages) || [];
        var drres = [];
        for (var dj = 0; dj < drmsgs.length; dj++) {
          if (!drmsgs[dj].ts) continue;
          var dnm = await nameOf(drmsgs[dj].user);
          var dtext = await resolveMentions(drmsgs[dj].text || "", nameOf);
          var dav = drmsgs[dj].user ? await nameOf.avatar(drmsgs[dj].user) : "";
          var dto = await toLineFor(dmembers, drmsgs[dj].user, uid, nameOf);
          drres.push(replyToMsg(drmsgs[dj], dmeta, dcid, replyRoots[rk], dnm, dtext, uid, dav, dto));
        }
        ingest(accountId, accountName, drres);
      }
    }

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
      seenIds: Object.keys(seen), complete: run.complete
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
  // it can't tell "no longer there" from "not read", so it must not take anything out.
  function postSlackInboxTruth(accountId, ids, complete) {
    try {
      chrome.runtime.sendMessage({
        type: "BENTO_INBOX_TRUTH",
        source: "slack",
        account: accountId,
        ids: ids,
        complete: complete,
        removals: complete
      }, function () { void chrome.runtime.lastError; });
    } catch (e) { void e; }
  }

  // One backfill at a time: the alarm, a Re-sync and the page's own auto-run can all ask at once, and two
  // together would double the calls to Slack. A request during a run is served by that run.
  var _running = null;
  function backfill(cutoffMs) {
    if (!_running) {
      _running = runBackfill(cutoffMs)
        .catch(function (err) {
          console.warn("Bento: Slack backfill failed", err); // stays in the tab; the diag carries no text
          reportDiag({ slack_backfill: 1, ok: false });
        })
        .then(function () { _running = null; });
    }
    return _running;
  }

  // Group signed-in workspaces by resolved Bento account, then backfill each account once.
  async function runBackfill(cutoffMs) {
    var teams = allTeams().filter(function (t) { return !!t.token; });
    var accounts = Object.create(null); // id -> { name, tokens:[] }
    for (var i = 0; i < teams.length; i++) {
      var acct = await accountFor(teams[i]);
      // A grid account spans workspaces, so label it with its resolved name tagged as a grid
      // rather than a bare id; account-specific identifiers stay out of the repo and come from
      // Slack metadata at runtime.
      var name = acct.grid ? ((acct.name || "Slack") + " (grid)") : (acct.name || acct.id);
      if (!accounts[acct.id]) accounts[acct.id] = { name: name, tokens: [] };
      accounts[acct.id].tokens.push(teams[i].token);
    }
    var truths = [];
    var ids = Object.keys(accounts);
    for (var a = 0; a < ids.length; a++) {
      var run = { complete: true, tally: {} };
      var r = await backfillAccount(ids[a], accounts[ids[a]].name, accounts[ids[a]].tokens, cutoffMs, run);
      // Post a truth for every processed account, even one with no matches, so messages that
      // have left the window are reconciled out of an account that is now empty.
      truths.push({ account: r.account, ids: r.seenIds || [], complete: r.complete });
      // One line per account, counts only.
      reportDiag(Object.assign({ slack_backfill: 1, ok: true, accounts: ids.length, matched: r.matched,
        threads: r.threads, complete: r.complete }, run.tally));
    }
    // Let the per-page ingest POSTs land first (they're fire-and-forget through the worker), then set
    // inbox truth. A row that ingests after this still gets picked up on the next run -- the backfill
    // is idempotent and re-runs each sweep.
    await wait(4000);
    for (var t = 0; t < truths.length; t++) postSlackInboxTruth(truths[t].account, truths[t].ids, truths[t].complete);
  }

  var BACKFILL_THROTTLE_MS = 2 * 3600 * 1000; // at most one auto-backfill every 2h per browser.

  // Run the backfill unless one ran recently (the worker's periodic sweep also triggers it, so this
  // just keeps history fresh while Scott has Slack open without re-paging on every navigation).
  async function maybeBackfill() {
    try {
      var got = await chrome.storage.local.get("bentoSlackBackfillAt");
      if (Date.now() - (got.bentoSlackBackfillAt || 0) < BACKFILL_THROTTLE_MS) return;
      await chrome.storage.local.set({ bentoSlackBackfillAt: Date.now() });
    } catch (e) { void e; }
    backfill(null);
  }

  // The worker pokes the backfill via BENTO_SLACK_BACKFILL (end of the full sweep); this ignores the
  // throttle so an explicit sweep always runs.
  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "BENTO_SLACK_BACKFILL") return;
    var cutoff = typeof message.cutoffMs === "number" ? message.cutoffMs : null;
    backfill(cutoff);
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

  window.BentoSlackApi = {
    probe: probe, dryRun: dryRun, backfill: backfill, call: call, allTeams: allTeams,
    // The conversation type the backfill settled for an id, or "" when it hasn't met it.
    knownType: function (cid) { return _knownTypes[cid] || ""; },
    // Resolve "<@U…>"/"<@U…|handle>" id-mentions in arbitrary text to "@DisplayName". Returns a
    // Promise<string>; never rejects (unresolved ids fall back to "@<id>").
    resolveMentionsInText: function (text) { return resolveMentions(text, sharedNameOf()); }
  };

  // Auto-run once per page load (never in a sweep tab), after the client has settled: a load marker
  // and the throttled backfill. (The dry-run is kept on BentoSlackApi.dryRun for manual diagnostics.)
  if (!/[?&]bentosweep=1/.test(window.location.search || "")) {
    reportDiag({ slack_api_loaded: 1, host: window.location.host });
    setTimeout(function () {
      try { maybeBackfill(); } catch (e) { void e; }
    }, 10000);
  }
})();
