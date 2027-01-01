// linkedin-content.js — Bento LinkedIn messaging source (https://www.linkedin.com/messaging/*).
//
// Loads after common.js in the same ISOLATED world and registers a "linkedin" source. It does NOT scrape
// the DOM: LinkedIn's messaging DOM has no stable thread ids, no machine timestamps, and a virtualised,
// sparse pane, so a DOM scrape cannot work. The page instead drives everything off its own voyager
// GraphQL, so Bento OBSERVES those responses -- the same model as gmail-sync.js watching Gmail's sync
// requests, and Slack's read-only web path feeding ingest. linkedin-graphql.js (a MAIN-world,
// document_start script) hooks fetch/XHR, recognises the three messaging queries, and bridges each
// response's text here over window.postMessage ({bento:"bento-li-gql", kind, body}); this file parses
// that JSON into rows and ingests them.
//
// This file only READS, and adds ZERO requests. What Scott does in Bento (send, react, archive...) and the
// history walk are in linkedin-actions.js. No token, cookie or session secret is ever read or sent; message
// text and names never enter a log (the diag carries counts and boolean markers only). From the DOM it reads
// which conversation is open, and four things only the drawn page shows: a list row's label ("Sponsored"), a
// row that has moved on since the last data arrived, whose reaction is whose, and who wrote a shared post and what it
// says (a message's own data only points to the post).
//
// The parser is MARKER-BASED, never path-based: the exact voyager schema is unconfirmed and churns, so
// hard-coding deep field paths would repeat the DOM mistake. It walks the parsed JSON recursively and
// recognises nodes by STABLE urn/shape markers (an entityUrn containing "msg_conversation" or
// "msg_message"; a body.text beside a deliveredAt/createdAt epoch). All the parse/row helpers below sit
// at module scope (no DOM) so they are unit-testable under node exactly like the other sources.

var LINKEDIN_SNIPPET_LEN = 200;
var BENTO_LI_POST_LEN = 300; // of a shared post's words; its link leads to the rest

// The one fixed LinkedIn account. The page does not reliably expose Scott's own name, and a LinkedIn
// session is never an identity, so every conversation files under this single account. Kept in step
// with src/bento/models.py LINKEDIN_ACCOUNT, which routes it to the personal summary provider,
// fail-closed (a LinkedIn chat is private data, never a work/Vertex model).
var LINKEDIN_ACCOUNT = "linkedin";
var LINKEDIN_ACCOUNT_NAME = "LinkedIn";

function bentoLiToSnippet(body) {
  var one = (body || "").replace(/\s+/g, " ").trim();
  return one.length > LINKEDIN_SNIPPET_LEN ? one.slice(0, LINKEDIN_SNIPPET_LEN) : one;
}

function bentoLiFirstLineOf(body) {
  var lines = (body || "").split("\n");
  for (var i = 0; i < lines.length; i++) {
    var ln = lines[i].replace(/\s+/g, " ").trim();
    if (ln) return ln.length > LINKEDIN_SNIPPET_LEN ? ln.slice(0, LINKEDIN_SNIPPET_LEN) : ln;
  }
  return "";
}

// A short, stable, COLON-FREE hash. source_message_id must carry no colon: the server's set_inbox_truth
// splits an id at its first colon to match message_id, so a colon would misalign it.
function bentoLiHash(s) {
  var h = 5381;
  var str = String(s || "");
  for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// A content-addressed, COLON-FREE media id for an attachment image: the message id and the image's index,
// hashed (reusing bentoLiHash, so an id never carries a colon -- see above). Mirrors the other sources'
// mediaId so the server stores it and /api/media serves it the same way (S14).
function bentoLiMediaId(sourceMessageId, index) {
  return "P" + bentoLiHash(String(sourceMessageId || "") + "#" + String(index));
}

// The conversation id out of a LinkedIn "/messaging/thread/<id>/" href (or path). "" when absent. Used
// ONLY to tell which conversation the page currently has open (the one DOM signal this source reads).
function bentoLiConvIdFromHref(href) {
  var m = (href || "").match(/\/messaging\/thread\/([^/?#]+)/);
  return m && m[1] !== "new" ? m[1].replace(/%3D/gi, "=") : ""; // "new" is the New message form
}

// The thread-id fragment out of a conversation URN. A conversation URN looks like
//   "urn:li:msg_conversation:(urn:li:fsd_profile:ACoAA...,2-ZmZm...==)"
// and the id the URL uses (and the server groups on) is the part after the LAST "," and before the
// closing ")" -- e.g. "2-ZmZm...==". It is colon-free. Returns "" when there is no "(...)" tuple (junk).
function bentoLiThreadIdFromUrn(urn) {
  var s = String(urn || "");
  var open = s.indexOf("(");
  var close = s.lastIndexOf(")");
  if (open < 0 || close <= open) return "";
  var inner = s.slice(open + 1, close);
  var comma = inner.lastIndexOf(",");
  var frag = (comma >= 0 ? inner.slice(comma + 1) : inner).trim();
  return frag;
}

// The bare member id out of a profile/member URN, e.g. "urn:li:fsd_profile:ACoAAjane" -> "ACoAAjane".
// Stops at the first comma so it also pulls the FIRST tuple element of a conversation URN (the mailbox
// owner). "" when the URN is not a recognised member form.
function bentoLiMemberIdFromUrn(urn) {
  var s = String(urn || "");
  var m = s.match(/urn:li:(?:fsd_profile|fs_miniProfile|fsd_messagingMember|member):([A-Za-z0-9_-]+)/);
  return m ? m[1] : "";
}

// A millisecond epoch -> integer seconds; null for a non-positive or unparseable value (the server then
// orders that row by received_at).
function bentoLiMsToSeconds(ms) {
  var n = Number(ms);
  if (!isFinite(n) || n <= 0) return null;
  return Math.floor(n / 1000);
}

// An ISO display date from epoch seconds, "" when there is no usable ts. Display only; ordering uses ts.
function bentoLiDateFromTs(ts) {
  if (typeof ts !== "number" || !isFinite(ts)) return "";
  try {
    return new Date(ts * 1000).toISOString();
  } catch (e) {
    void e;
    return "";
  }
}

// --- Marker-based JSON walk ---------------------------------------------------------------------------
// Walk the parsed GraphQL JSON recursively and hand every plain OBJECT node (not arrays) to onNode. A
// WeakSet guards against the cyclic references voyager's normalised store can contain. onNode throwing on
// one node never aborts the walk; bentoLiWalk.failures counts it by the kind of error, for the diagnostic. ``skip`` names a
// key not to go into. DOM-free.
bentoLiWalk.failures = {};
function bentoLiWalk(json, onNode, skip) {
  var seen = typeof WeakSet !== "undefined" ? new WeakSet() : null;
  (function visit(node) {
    if (!node || typeof node !== "object") return;
    if (seen) {
      if (seen.has(node)) return;
      seen.add(node);
    }
    if (!Array.isArray(node)) {
      try {
        onNode(node);
      } catch (e) {
        var kind = String((e && e.name) || "unknown").replace(/[^A-Za-z]/g, "");
        bentoLiWalk.failures[kind] = (bentoLiWalk.failures[kind] || 0) + 1;
      }
    }
    for (var k in node) {
      if (k !== skip && Object.prototype.hasOwnProperty.call(node, k)) {
        var v = node[k];
        if (v && typeof v === "object") visit(v);
      }
    }
  })(json);
}

// The node's OWN entity urn (entityUrn or *entityUrn), "" when it has none. A node is classified by its
// OWN urn, never a nested backlink, so a message's "conversation" backlink never mis-types it.
function bentoLiOwnUrn(node) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return "";
  if (typeof node.entityUrn === "string") return node.entityUrn;
  if (typeof node["*entityUrn"] === "string") return node["*entityUrn"];
  return "";
}

// A string, or the ".text" of a {text:"..."} wrapper, else "". voyager wraps display strings as
// {text:"..."} (firstName/lastName/name/title), so this unwraps either shape.
function bentoLiTextOf(v) {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && typeof v.text === "string") return v.text;
  return "";
}

// What LinkedIn shows for someone it gives no name for.
var BENTO_LI_NO_NAME = "LinkedIn Member";

// The better of two names for one person: a real one, whichever order they came in, else the stand-in.
function bentoLiBetterName(a, b) {
  return a && a !== BENTO_LI_NO_NAME ? a : b || a || "";
}

// A display name for a member-like node: firstName + lastName (each a .text wrapper), else name.text,
// else title.text. "" when the node carries no name fields (so a bare sender urn is skipped).
// A conversation participant holds its urn itself but its name one level down, in participantType.member (or
// organization/custom/agent); one LinkedIn gives no name for is "LinkedIn Member", as LinkedIn shows it.
function bentoLiNameOfMember(node) {
  if (!node || typeof node !== "object") return "";
  var kinds = node.participantType;
  if (kinds && typeof kinds === "object") {
    for (var kind in kinds) {
      var inner = bentoLiNameOfMember(kinds[kind]);
      if (inner) return inner;
    }
    return BENTO_LI_NO_NAME;
  }
  var first = bentoLiTextOf(node.firstName);
  var last = bentoLiTextOf(node.lastName);
  var full = (first + " " + last).replace(/\s+/g, " ").trim();
  if (full) return full;
  var n = bentoLiTextOf(node.name) || bentoLiTextOf(node.title);
  return n ? n.replace(/\s+/g, " ").trim() : "";
}

// The profile urn associated with a node (profileUrn / *profileUrn / hostIdentityUrn, else its own urn
// when that is a bare fsd_profile urn). "" when none. Used to count participants and to drop self.
function bentoLiProfileUrnOf(node) {
  if (!node || typeof node !== "object") return "";
  if (typeof node.profileUrn === "string") return node.profileUrn;
  if (typeof node["*profileUrn"] === "string") return node["*profileUrn"];
  if (typeof node.hostIdentityUrn === "string") return node.hostIdentityUrn;
  var u = bentoLiOwnUrn(node);
  if (u && u.indexOf("fsd_profile") >= 0 && u.indexOf("(") < 0) return u;
  return "";
}

// Whether a node is a MESSAGE node: its own urn contains "msg_message", OR it has a body.text string
// beside a deliveredAt/createdAt epoch number. Marker-based so a renamed wrapper still matches.
function bentoLiIsMessageNode(node) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return false;
  var urn = bentoLiOwnUrn(node);
  if (urn && urn.indexOf("msg_message") >= 0) return true;
  var when = node.deliveredAt != null ? node.deliveredAt : node.createdAt;
  return !!bentoLiTextOf(node.body) && typeof when === "number";
}

// The sender's member id for a message node: from a nested sender / *sender (hostIdentityUrn, else a
// profile/entity urn), else "". A missed sender only mislabels direction; it never sends anything.
function bentoLiSenderIdOf(node) {
  var s = node.sender != null ? node.sender : node["*sender"];
  if (typeof s === "string") return bentoLiMemberIdFromUrn(s);
  if (s && typeof s === "object") {
    var urn =
      (typeof s.hostIdentityUrn === "string" && s.hostIdentityUrn) ||
      (typeof s.entityUrn === "string" && s.entityUrn) ||
      (typeof s.profileUrn === "string" && s.profileUrn) ||
      (typeof s["*profileUrn"] === "string" && s["*profileUrn"]) ||
      "";
    return bentoLiMemberIdFromUrn(urn);
  }
  return "";
}

// The conversation id a message belongs to: a "conversation" backlink urn (its last-comma fragment),
// else the "2-..." tuple element inside the message's OWN urn when that names a conversation before the message.
// A urn of two parts, (person, message), names none: its "2-..." is the message itself. Else "".
function bentoLiConvIdOfMessage(node) {
  var c = node.conversation != null ? node.conversation : node["*conversation"];
  var curn = "";
  if (typeof c === "string") curn = c;
  else if (c && typeof c === "object") {
    curn =
      (typeof c.entityUrn === "string" && c.entityUrn) ||
      (typeof c["*entityUrn"] === "string" && c["*entityUrn"]) ||
      "";
  }
  if (!curn && typeof node.conversationUrn === "string") curn = node.conversationUrn;
  if (!curn && typeof node["*conversationUrn"] === "string") curn = node["*conversationUrn"];
  if (curn) return bentoLiThreadIdFromUrn(curn);
  var own = bentoLiOwnUrn(node);
  if (own && own.indexOf("(") >= 0) {
    var inner = own.slice(own.indexOf("(") + 1, own.lastIndexOf(")"));
    var parts = inner.split(",");
    for (var i = 0; i < parts.length && parts.length > 2; i++) {
      var p = parts[i].trim();
      if (p.indexOf("2-") === 0) return p;
    }
  }
  return "";
}

// A {memberId: displayName} map over an entire payload. Walk every node; when a node carries BOTH a
// display name (bentoLiNameOfMember) AND a profile/member urn (bentoLiProfileUrnOf -> member id), record
// map[memberId] = name, first non-empty winning. This is what lets a bare sender urn (messages often
// carry only the sender's urn, no name) resolve to a real display name carried on a participant node.
function bentoLiMemberNameMap(json) {
  var map = {};
  bentoLiWalk(json, function (node) {
    var name = bentoLiNameOfMember(node);
    if (!name) return;
    var id = bentoLiMemberIdFromUrn(bentoLiProfileUrnOf(node));
    if (id) map[id] = bentoLiBetterName(map[id], name);
  });
  return map;
}

// Content-free key-path discovery, for pinning a live shape headlessly. Walks an observed payload and
// returns an OBJECT whose KEYS are the dotted paths (array indices collapsed to "[]") where either the key
// NAME contains one of keyTokens (case-insensitive) or -- when matchProfileUrn is set -- the leaf string
// value is a member profile urn; every value is the boolean true. ONLY schema field NAMES ever appear: never
// a value, a display name, message text, or the urn itself. The /api/diag logger logs key names verbatim and
// reduces string VALUES to length, so carrying the paths as KEYS (not values) is what lets Prime's live run
// reveal where LinkedIn keeps the viewer id, or a message's reactions, without leaking any content. Capped so
// a large payload can't flood the log. JSON parsed from text has no cycles, so no cycle guard is needed.
function bentoLiKeyPaths(json, keyTokens, matchProfileUrn, cap) {
  var out = {};
  var count = 0;
  var limit = cap || 40;
  var tokens = (keyTokens || []).map(function (t) { return String(t).toLowerCase(); });
  function record(path) {
    if (count >= limit || out[path]) return;
    out[path] = true;
    count++;
  }
  (function visit(node, path) {
    if (count >= limit || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (var i = 0; i < node.length; i++) visit(node[i], path + "[]");
      return;
    }
    for (var k in node) {
      if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
      var kl = k.toLowerCase();
      var child = path ? path + "." + k : k;
      for (var t = 0; t < tokens.length; t++) {
        if (kl.indexOf(tokens[t]) >= 0) {
          record(child);
          break;
        }
      }
      var v = node[k];
      if (matchProfileUrn && typeof v === "string" && v.indexOf("urn:li:fsd_profile:") === 0) record(child);
      if (v && typeof v === "object") visit(v, child);
    }
  })(json, "");
  return out;
}

// Self (Scott) from the one participant LinkedIn itself marks as at distance SELF; "" when none is.
function bentoLiSelfIdFromDistance(json) {
  var found = "";
  bentoLiWalk(json, function (node) {
    var member = (node.participantType || {}).member || {};
    if (!found && member.distance === "SELF") found = bentoLiMemberIdFromUrn(bentoLiProfileUrnOf(node));
  });
  return found;
}

// Self (Scott) from an EXPLICIT viewer/mailbox field. Walk for any of a known set of keys carrying a
// member urn (as a bare string, or an object with a profile/entity/host urn) and return its member id.
// This is the authoritative path when the payload names the viewer; "" when none is present.
function bentoLiSelfIdFromField(json) {
  var found = "";
  var keys = [
    "mailboxUrn", "*mailboxUrn",
    "viewer", "*viewer",
    "viewerUrn", "*viewerUrn",
    "me", "*me",
    "owner", "*owner",
    "hostViewerUrn", "*hostViewerUrn"
  ];
  bentoLiWalk(json, function (node) {
    if (found) return;
    for (var i = 0; i < keys.length; i++) {
      var v = node[keys[i]];
      var urn = "";
      if (typeof v === "string") urn = v;
      else if (v && typeof v === "object") {
        urn =
          (typeof v.entityUrn === "string" && v.entityUrn) ||
          (typeof v["*entityUrn"] === "string" && v["*entityUrn"]) ||
          (typeof v.hostIdentityUrn === "string" && v.hostIdentityUrn) ||
          (typeof v.profileUrn === "string" && v.profileUrn) ||
          (typeof v["*profileUrn"] === "string" && v["*profileUrn"]) ||
          "";
      }
      if (urn) {
        var id = bentoLiMemberIdFromUrn(urn);
        if (id) {
          found = id;
          return;
        }
      }
    }
  });
  return found;
}

// Self (Scott) by the COMMON-PARTICIPANT heuristic: Scott sits in EVERY conversation, each counterpart in
// only one/few, so tally how many DISTINCT conversations each participant member id appears in and take
// the clear winner -- an id in >= 2 conversations that strictly beats every other. Otherwise "", because a
// wrong self id flips every direction (an unclear signal must not guess). Data-driven, so it rides churn.
function bentoLiSelfIdCommon(json) {
  var counts = Object.create(null);
  bentoLiWalk(json, function (convNode) {
    var urn = bentoLiOwnUrn(convNode);
    if (!urn || urn.indexOf("msg_conversation") < 0) return;
    var here = Object.create(null);
    bentoLiWalk(convNode, function (n) {
      var pid = bentoLiMemberIdFromUrn(bentoLiProfileUrnOf(n));
      if (pid) here[pid] = true;
    });
    for (var pid in here) {
      if (Object.prototype.hasOwnProperty.call(here, pid)) {
        counts[pid] = (counts[pid] || 0) + 1;
      }
    }
  });
  var bestId = "";
  var bestN = 0;
  var tie = false;
  for (var id in counts) {
    if (!Object.prototype.hasOwnProperty.call(counts, id)) continue;
    var n = counts[id];
    if (n > bestN) {
      bestN = n;
      bestId = id;
      tie = false;
    } else if (n === bestN) {
      tie = true;
    }
  }
  return bestN >= 2 && bestId && !tie ? bestId : "";
}

// Resolve self: the EXPLICIT viewer/mailbox field first (bentoLiSelfIdFromField), else the COMMON-
// PARTICIPANT heuristic (bentoLiSelfIdCommon). The old "first tuple element of a conversation urn"
// heuristic is deliberately dropped -- it is known-unreliable (the mailbox owner is not always the first
// tuple element), and a wrong self id flips sender/direction, whereas "" merely treats every message as
// incoming (safe: it only mislabels a sender, never sends). Prefer "" over a wrong guess.
function bentoLiResolveSelfId(json) {
  return bentoLiSelfIdFromField(json) || bentoLiSelfIdCommon(json) || "";
}

// Who a node is: a member id, else (a page or other non-member taking part) a participant's own urn.
function bentoLiParticipantId(node) {
  return bentoLiMemberIdFromUrn(bentoLiProfileUrnOf(node)) ||
    (node.participantType ? bentoLiProfileUrnOf(node) || bentoLiOwnUrn(node) : "");
}

// Whether Scott is the only one in a conversation. False while its participants aren't known.
function bentoLiIsAlone(convNode, selfId) {
  var people = convNode.conversationParticipants;
  return !!selfId && Array.isArray(people) && people.length > 0 &&
    people.every(function (p) { return bentoLiParticipantId(p) === selfId; });
}

// The conversation's COUNTERPART display names: every participant member id within the node that is NOT
// selfId, de-duped and in walk order. A participant that carries only a urn (no name fields) still
// resolves via nameMap. This REPLACES "the full participant list" -- self is always excluded, so the row
// to_line it feeds never contains Scott, and a 1:1 yields exactly the one other party.
function bentoLiCounterparts(convNode, selfId, nameMap) {
  var names = [];
  var seen = Object.create(null);
  var map = nameMap || {};
  bentoLiWalk(convNode, function (node) {
    var pid = bentoLiParticipantId(node);
    if (!pid) return;
    if (selfId && pid === selfId) return;
    var name = bentoLiBetterName(bentoLiNameOfMember(node), map[pid]);
    if (!name || seen[name]) return;
    seen[name] = true;
    names.push(name);
  });
  return names;
}

// What to show for the parts of a message that aren't text, from its renderContent list: each a short label in
// brackets, with its name when it has one. A key this doesn't know still says something is there.
var BENTO_LI_PARTS = {
  file: "File", vectorImage: "Photo", image: "Photo", video: "Video", audio: "Voice message", externalMedia: "Link",
  hostUrnData: "Shared post", videoMeeting: "Video meeting", forwardedMessageContent: "Forwarded message",
  unavailableContent: "Unavailable content"
};
var BENTO_LI_NOT_PARTS = { repliedMessageContent: true, awayMessage: true, messageAdRenderContent: true };

function bentoLiPartsText(renderContent) {
  var out = [];
  (Array.isArray(renderContent) ? renderContent : []).forEach(function (part) {
    for (var key in part || {}) {
      var v = part[key];
      if (!v || typeof v !== "object" || BENTO_LI_NOT_PARTS[key]) continue;
      var name = bentoLiTextOf(v.name) || bentoLiTextOf(v.title) || bentoLiTextOf(v.messageBody) || bentoLiTextOf(v.body);
      out.push("[" + (BENTO_LI_PARTS[key] || "Attachment") + (name ? ": " + bentoLiToSnippet(name) : "") + "]");
    }
  });
  return out.join("\n");
}

// The labels bentoLiPartsText writes, in a message's words or its snippet.
var BENTO_LI_LABEL = new RegExp("\\s*\\[(?:" + Array.from(new Set(Object.values(BENTO_LI_PARTS))).join("|") + "|Attachment)(?:: [^\\]]*)?\\]", "g");

function bentoLiWithoutLabels(s) {
  return String(s || "").replace(BENTO_LI_LABEL, "").trim();
}

// Where LinkedIn keeps pictures, the only places one is ever fetched from: its image servers, and for a picture in a
// message its own site, which answers only the signed-in page (a2935).
var LINKEDIN_CDN = /^https:\/\/(?:[a-z0-9.-]+\.licdn\.com|www\.linkedin\.com\/dms)\//;

// The addresses of a message's pictures, each at its largest. Its data gives a root and the ending of each size
// ({rootUrl, artifacts: [{width, height, fileIdentifyingUrlPathSegment}]}), or a root that is whole (a2913).
function bentoLiPictureUrls(renderContent) {
  var urls = [];
  (Array.isArray(renderContent) ? renderContent : []).forEach(function (part) {
    var image = part && (part.vectorImage || part.image);
    if (!image || typeof image.rootUrl !== "string") return;
    var largest = (Array.isArray(image.artifacts) ? image.artifacts : []).reduce(function (best, a) {
      return a && (!best || a.width * a.height > best.width * best.height) ? a : best;
    }, null);
    var url = image.rootUrl + ((largest && largest.fileIdentifyingUrlPathSegment) || "");
    if (LINKEDIN_CDN.test(url)) urls.push(url);
  });
  return urls;
}

// Where a file on a message may be fetched from: LinkedIn itself, or its file servers.
function bentoLiFileUrl(url) {
  return typeof url === "string" && (url.indexOf("https://www.linkedin.com/") === 0 || LINKEDIN_CDN.test(url)) ? url : "";
}

// The files on a message, for Bento to list by name: {name, mime, size, url}. ``url`` is "" when it isn't LinkedIn's
// own; the file then opens in LinkedIn instead (a2924).
function bentoLiFilesOf(renderContent) {
  return (Array.isArray(renderContent) ? renderContent : []).map(function (part) { return part && part.file; })
    .filter(function (file) { return file && typeof file === "object"; })
    .map(function (file) {
      return { name: bentoLiTextOf(file.name), mime: String(file.mediaType || ""), size: Number(file.byteSize) || 0, url: bentoLiFileUrl(file.url) };
    });
}

// The public address of a post named anywhere in ``s`` by its urn, "" when none is.
function bentoLiPostUrl(s) {
  var urn = /urn(?::|%3A)li(?::|%3A)(activity|ugcPost|share)(?::|%3A)(\d+)/i.exec(String(s || ""));
  return urn ? "https://www.linkedin.com/feed/update/urn:li:" + urn[1] + ":" + urn[2] + "/" : "";
}

// The post a message shares, as {url, author, words}, or null when it shares none. Its data gives the address at most.
function bentoLiPostOf(renderContent) {
  var post = null;
  (Array.isArray(renderContent) ? renderContent : []).forEach(function (part) {
    if (part && part.hostUrnData && !post) post = { url: bentoLiPostUrl(JSON.stringify(part.hostUrnData)), author: "", words: "" };
  });
  return post;
}

// A message's words as Bento shows them: with whose post it shares, how that starts, and its address, as far as known.
// ``body`` itself stays as LinkedIn's data gave it, since the message's id is made from it.
function bentoLiShownText(msg) {
  var label = "[" + BENTO_LI_PARTS.hostUrnData + "]";
  var body = msg.body || "";
  var at = msg.post ? body.lastIndexOf(label) : -1;
  if (at < 0) return body;
  var words = msg.post.words;
  if (words.length > BENTO_LI_POST_LEN) words = words.slice(0, BENTO_LI_POST_LEN).trim() + "…";
  return body.slice(0, at) + label.slice(0, -1) + (msg.post.author ? " by " + msg.post.author : "") + (words ? ": " + words : "")
    + "]" + (msg.post.url ? "\n" + msg.post.url : "") + body.slice(at + label.length);
}

// The words of the message this one replies to, "" when it isn't a reply.
function bentoLiQuotedText(renderContent) {
  var quoted = "";
  (Array.isArray(renderContent) ? renderContent : []).forEach(function (part) {
    var v = part && part.repliedMessageContent;
    if (!v || quoted) return;
    var original = v.originalMessage || {};
    quoted = bentoLiTextOf(v.messageBody) || bentoLiTextOf(original.body) || bentoLiPartsText(original.renderContent);
  });
  return bentoLiToSnippet(quoted);
}

// A message's reactions as Bento stores them, [{emoji, count, mine}] in JSON. undefined when the node says
// nothing about reactions, so a thinner copy of a message never clears the ones already known.
function bentoLiReactionsOf(node) {
  if (!Array.isArray(node.reactionSummaries)) return undefined;
  var out = [];
  node.reactionSummaries.forEach(function (r) {
    if (!r || !r.emoji || !(r.count > 0)) return;
    out.push(r.viewerReacted === true ? { emoji: r.emoji, count: r.count, mine: true } : { emoji: r.emoji, count: r.count });
  });
  return out.length ? JSON.stringify(out) : "";
}

// The reactor display names a DOM reaction pill's accessible name/title exposes, read-only (a2878). LinkedIn
// writes them as "👍 Ann Lee, Bob Ng" or "Ann Lee and Bob Ng reacted with 👍"; strip the emoji and the
// "reacted with" clause, split on commas and a joining "and"/"&", drop a bare count, de-dupe keeping order.
// [] when the label names nobody (e.g. a plain "👍 2"), so the row carries reactors only where they show.
function bentoLiReactorsFrom(label) {
  if (!label) return [];
  var s = String(label)
    .replace(/\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|\p{Emoji_Modifier})*/gu, " ")
    .replace(/\breacted with\b/gi, " ");
  var seen = Object.create(null), out = [];
  s.split(/,|\s+&\s+|\s+and\s+/i).forEach(function (part) {
    var name = part.trim();
    if (!name || /^\d+$/.test(name) || seen[name]) return;
    seen[name] = true;
    out.push(name);
  });
  return out;
}

// One message node as a plain record, or null for a bare reference to a message (no time, or nothing in it).
function bentoLiMessageRecord(node, selfId, nameMap) {
  if (!bentoLiIsMessageNode(node)) return null;
  var at = Number(node.deliveredAt != null ? node.deliveredAt : node.createdAt);
  var ts = bentoLiMsToSeconds(at);
  var format = String(node.messageBodyRenderFormat || "");
  var words = [bentoLiTextOf(node.body), bentoLiPartsText(node.renderContent)].filter(Boolean).join("\n");
  if (!words && format === "RECALLED") words = "[Message deleted]";
  if (ts === null || !words) return null;
  var senderId = bentoLiSenderIdOf(node);
  return {
    cid: bentoLiConvIdOfMessage(node),
    urn: bentoLiOwnUrn(node),
    body: words,
    ts: ts,
    ms: at,
    // Has the send settled at LinkedIn? A just-sent bubble is drawn OPTIMISTICALLY before the server
    // accepts it: it has no real message urn yet (no "msg_message" entity) and no deliveredAt. Once it
    // settles it gains both (even an undelivered-but-sent message carries the urn). This flags the
    // still-sending render so the harvest can skip storing it as a second copy of the sent message (a2874).
    delivered: node.deliveredAt != null,
    senderId: senderId,
    senderName: (nameMap || {})[senderId] || "",
    outgoing: !!(selfId && senderId && senderId === selfId),
    system: format === "SYSTEM",
    post: bentoLiPostOf(node.renderContent),
    pictures: bentoLiPictureUrls(node.renderContent),
    files: bentoLiFilesOf(node.renderContent),
    subject: bentoLiTextOf(node.subject),
    replyTo: bentoLiQuotedText(node.renderContent),
    reactions: bentoLiReactionsOf(node)
  };
}

// The latest preview message inside a conversation node, or null when the node nests no message. "Latest"
// is the max ts.
function bentoLiLatestMessageIn(convNode, selfId, nameMap) {
  var best = null;
  bentoLiWalk(convNode, function (node) {
    var cur = bentoLiMessageRecord(node, selfId, nameMap);
    if (cur && (!best || cur.ts >= best.ts)) best = cur;
  }, "renderContent");
  return best;
}

// The conversation's label in Bento's list. LinkedIn's own words for it (``type``) are "Sponsored" or
// "InMail"; a conversation in its Other tab carries the SECONDARY_INBOX category.
function bentoLiChip(conv) {
  var type = String(conv.type || "");
  if (/sponsored|linkedin offer/i.test(type)) return "Sponsored";
  if (/inmail/i.test(type)) return "InMail";
  if ((conv.categories || []).indexOf("SECONDARY_INBOX") >= 0) return "Other";
  return conv.group ? "Group DM" : "DM";
}

// Put a newer copy of a conversation over the one held. The realtime stream sends only the fields that
// changed, so the others stay; "read" clears a count left from before. Mutates and returns ``held``.
function bentoLiMergeConversation(held, node) {
  for (var k in node) {
    if (node[k] === null || node[k] === undefined) continue;
    if (k === "messages") {
      var had = bentoLiLatestMessageIn(held.messages);
      var got = bentoLiLatestMessageIn(node.messages);
      if (had && (!got || got.ts < had.ts)) continue;
    }
    held[k] = node[k];
  }
  if (node.read === true && node.unreadCount === undefined) held.unreadCount = 0;
  if (node.unreadCount === 0 && node.read === undefined) held.read = true;
  return held;
}

// Parse a conversations payload into plain conversation records, one per node whose OWN urn contains
// "msg_conversation". Each: {id, group, unread, ts, snippet, counterparts, alone, name, senderName, outgoing}.
// counterparts are the participants EXCEPT self (never Scott); name is the group title else counterparts
// joined; group is groupChat/title/>1 counterpart; ts/snippet/senderName/outgoing come from the latest
// nested preview message (its sender resolved through nameMap).
function bentoLiParseConversations(json, selfId, nameMap, latestOf) {
  var out = [];
  var seen = Object.create(null);
  var map = nameMap || {};
  bentoLiWalk(json, function (node) {
    var urn = bentoLiOwnUrn(node);
    if (!urn || urn.indexOf("msg_conversation") < 0) return;
    var id = bentoLiThreadIdFromUrn(urn);
    if (!id || seen[id]) return;
    seen[id] = true;
    var counterparts = bentoLiCounterparts(node, selfId, map);
    var title = bentoLiTextOf(node.title) || bentoLiTextOf(node.name);
    var group = node.groupChat === true || !!title || counterparts.length > 1;
    var unread =
      (typeof node.unreadCount === "number" && node.unreadCount > 0) || node.read === false;
    var latest = bentoLiLatestMessageIn(node, selfId, map);
    var held = latestOf && latestOf[id];
    if (held && (!latest || held.ts > latest.ts)) latest = held;
    out.push({
      id: id,
      group: group,
      type: bentoLiTextOf(node.conversationTypeText),
      categories: Array.isArray(node.categories) ? node.categories : [],
      unread: unread && !(latest && latest.system), // "X joined" is nobody writing to him
      ts: latest ? latest.ts : null,
      snippet: latest ? latest.body : "",
      counterparts: counterparts,
      alone: bentoLiIsAlone(node, selfId),
      name: title || counterparts.join(", "),
      senderName: latest ? latest.senderName : "",
      outgoing: latest ? latest.outgoing : false
    });
  });
  return out;
}

// Parse any payload into plain message records (bentoLiMessageRecord), in walk order. A quoted or forwarded
// original sits inside renderContent and is not a message of its own here, so that is not walked into. With
// selfId unknown every message is treated as incoming.
function bentoLiParseMessages(json, selfId, nameMap) {
  var out = [];
  bentoLiWalk(json, function (node) {
    var record = bentoLiMessageRecord(node, selfId, nameMap);
    if (record) out.push(record);
  }, "renderContent");
  return out;
}

// The one builder that knows the LinkedIn row contract. Its caller supplies a conversation id, an id
// prefix + colon-free seed, the sender/to fields, the displayed text, a ts, and (list rows only) an
// unread flag; this assembles the stored shape, groups on the conversation id and labels the chip.
// Returns null without a conversation id (nothing to group on).
function bentoLiRow(f) {
  var cid = f.cid || "";
  if (!cid) return null;
  var row = {
    source: "linkedin",
    source_message_id: f.prefix + cid + "_" + bentoLiHash(f.idSeed),
    source_thread_id: cid,
    from_name: f.from_name,
    from_address: f.from_address,
    to: f.to || "",
    subject: f.subject,
    chip: f.chip || (f.group ? "Group DM" : "DM"),
    date: f.date || "",
    snippet: f.snippet,
    body_text: f.body_text,
    body_html: "",
    eml: ""
  };
  if (typeof f.unread === "boolean") row.unread = f.unread;
  if (typeof f.ts === "number" && isFinite(f.ts)) row.ts = f.ts;
  if (f.reply_to) row.reply_to = f.reply_to;
  // Read whole from the message, so an empty value means there are none now; absent means not looked at.
  if (typeof f.reactions === "string") {
    row.reactions = f.reactions;
    row.reactions_read = true;
  }
  return row;
}

// A conversation's LIST row (prefix "L"), from a bentoLiParseConversations record. The id is seeded on
// name+snippet+ts, so a new message resurfaces the conversation while a re-observation keeps the id (never
// resurrecting one archived in Bento). The server (store/inbox.py get_thread) renders from the contract:
// from_name is the ACTUAL latest sender -- "me" for Scott, else conv.senderName, NEVER the joined list
// (the live bug: a 1:1's from_name named both of them); from_address "self" for Scott else "";
// to_line the COUNTERPARTS joined (self excluded) or "me" when none, as the server reads the other party
// from it, so it must never contain Scott.
function bentoLiConversationRow(conv) {
  if (!conv || !conv.id) return null;
  var counterparts = Array.isArray(conv.counterparts) ? conv.counterparts : [];
  var name = conv.name || "";
  var snippet = bentoLiToSnippet(conv.snippet || "");
  var own = !!conv.outgoing;
  var idSeed =
    name + "\x1f" + snippet + "\x1f" + (conv.ts === null || conv.ts === undefined ? "" : String(conv.ts));
  return bentoLiRow({
    cid: conv.id,
    prefix: "L",
    idSeed: idSeed,
    from_name: own ? "me" : (conv.senderName || name || ""),
    from_address: own ? "self" : "",
    to: counterparts.length ? counterparts.join(", ") : "me",
    subject: bentoLiFirstLineOf(snippet) || name,
    group: !!conv.group,
    chip: bentoLiChip(conv),
    snippet: snippet,
    body_text: snippet,
    ts: conv.ts,
    date: bentoLiDateFromTs(conv.ts),
    unread: !!conv.unread
  });
}

// Whether a conversation belongs in Bento's inbox: not one put away on LinkedIn. A Sponsored InMail
// counts, as LinkedIn itself shows it in Focused (a2883; a2820 used to force it out as an ad).
function bentoLiInInbox(conv) {
  var categories = conv.categories || [];
  return categories.indexOf("ARCHIVE") < 0 && categories.indexOf("SPAM") < 0;
}

/**
 * Where LinkedIn now keeps the conversations whose place this tab hasn't told Bento yet, or that moved since it did.
 * Only a change is news: a tab left open holds an old list, and repeating it would undo what was done elsewhere since.
 *
 * @param {Object[]} convs  conversation records (bentoLiParseConversations)
 * @param {Object<string, string>} told  conversation id -> the place last told; brought up to date in place
 * @returns {Object<string, string>} conversation id -> "inbox", or "away" when archived or in spam
 */
function bentoLiPlaceNews(convs, told) {
  var news = {};
  convs.forEach(function (conv) {
    var categories = conv.categories || [];
    var away = categories.indexOf("ARCHIVE") >= 0 || categories.indexOf("SPAM") >= 0;
    // Focused is INBOX, Other is SECONDARY_INBOX.
    var listed = categories.indexOf("INBOX") >= 0 || categories.indexOf("SECONDARY_INBOX") >= 0;
    var place = away ? "away" : listed ? "inbox" : "";
    if (!place || told[conv.id] === place) return;
    told[conv.id] = place;
    news[conv.id] = place;
  });
  return news;
}

// The inbox-truth id list for a set of parsed conversation records: each conversation's "L" ROW
// source_message_id -- NOT the bare conversation id. set_inbox_truth matches a posted id against the
// stored message_id ("linkedin:" + source_message_id), so the bare conversation id ("2-…") never
// matches a stored "linkedin:L2-…_<hash>" row and would set membership on nothing (the a2820 live bug:
// +0 into inbox). De-duped, with the currently-open conversation led first so a freshly opened thread
// surfaces at once. Only the "L" row carries a conversation's inbox membership (bubbles do not), exactly
// like Messenger. Pure and node-testable.
function bentoLiInboxIds(convRecords, openId) {
  var ids = [];
  var seen = Object.create(null);
  var openMid = "";
  var list = Array.isArray(convRecords) ? convRecords : [];
  for (var i = 0; i < list.length; i++) {
    if (!bentoLiInInbox(list[i])) continue;
    var lrow = bentoLiConversationRow(list[i]);
    if (!lrow) continue;
    var mid = lrow.source_message_id;
    if (seen[mid]) continue;
    seen[mid] = true;
    ids.push(mid);
    if (openId && list[i].id === openId) openMid = mid;
  }
  if (openMid) {
    ids = [openMid].concat(
      ids.filter(function (x) {
        return x !== openMid;
      })
    );
  }
  return ids;
}

// The authoritative placement sweep's SEEN-SET (a2892): the de-duped BARE conversation ids (``conv.id``, e.g.
// "2-abc…") of the in-inbox conversations. These are the ids the server keys the sweep on ("linkedin:" + id,
// the SAME shape ``places`` uses), NOT the "L" row source_message_id bentoLiInboxIds returns (that one keys the
// separate id-membership post and would match no stored thread for the sweep). bentoLiInInbox decides membership.
// Pure and node-testable.
function bentoLiInboxConvIds(convRecords) {
  var ids = [];
  var seen = Object.create(null);
  var list = Array.isArray(convRecords) ? convRecords : [];
  for (var i = 0; i < list.length; i++) {
    if (!bentoLiInInbox(list[i])) continue;
    var id = list[i] && list[i].id;
    if (!id || seen[id]) continue;
    seen[id] = true;
    ids.push(id);
  }
  return ids;
}

// The authoritative sweep's removal floor as epoch SECONDS -- the oldest DRAWN in-inbox conversation's activity
// time -- or null when no removal is safe, mirroring bentoMsgrRemovalFloor. The list is recency-ordered, so a
// floor at the oldest drawn conv keeps every virtualised (older, off-screen) conv safe while a thread gone at the
// source drops out; the server removes only an unseen thread newer than the floor. A STARRED conv is EXCLUDED (it
// may sit out of recency order, like a Messenger pin), yet still rides in the seen-set and is never swept. The
// time rounds UP past its whole second so an off-screen conv sharing it stays below the floor (server bound ``>=``);
// a LinkedIn conv carries a precise epoch-seconds ``ts``, so no DST day-rounding applies. Null when empty,
// all-starred, or no conv has a parseable time. Pure and DOM-free.
function bentoLiRemovalFloor(convRecords) {
  var list = Array.isArray(convRecords) ? convRecords : [];
  var floor = null;
  for (var i = 0; i < list.length; i++) {
    var conv = list[i] || {};
    if (!bentoLiInInbox(conv)) continue; // only the in-inbox seen-set anchors the floor
    if ((conv.categories || []).indexOf("STARRED") >= 0) continue; // a star sits out of recency order -> no floor
    var ts = conv.ts;
    if (typeof ts !== "number" || !isFinite(ts)) continue; // no parseable time -> contributes no floor
    var c = Math.floor(ts) + 1; // round up past the whole second the conv names
    if (floor === null || c < floor) floor = c; // the OLDEST drawn conv sets the floor
  }
  return floor;
}

// Mirror Messenger's gate: a complete walk with any ids is authoritative over the WHOLE list; otherwise only a
// floored PARTIAL read of at least INBOX_SWEEP_MIN conversations may sweep, and only within its drawn span. Pure.
var INBOX_SWEEP_MIN = 10;
function bentoLiShouldSweep(convIds, complete, floor) {
  var n = Array.isArray(convIds) ? convIds.length : 0;
  return (complete && n > 0) || (floor !== null && n >= INBOX_SWEEP_MIN);
}

// What a message's id is made from: its sender, second and words, which stay the same however it is heard of.
function bentoLiIdSeed(msg) {
  return (msg.senderId || "") + "\x1f" + (msg.ts === null || msg.ts === undefined ? "" : String(msg.ts)) + "\x1f" + (msg.body || "");
}

// Mark the messages whose id would be another's too: the same words from one person in one second. The
// earliest keeps the plain id, whichever was heard of first, and the others' exact times go into theirs. Going by the
// time, not the urn, one message heard of under two urns stays one.
function bentoLiMarkTwins(records) {
  var earliest = Object.create(null);
  function key(m) { return m.cid + "\x1f" + bentoLiIdSeed(m); }
  records.forEach(function (m) {
    var k = key(m);
    if (!(earliest[k] <= m.ms)) earliest[k] = m.ms;
  });
  records.forEach(function (m) { m.twin = earliest[key(m)] !== m.ms; });
}

// One message in an observed conversation (prefix "M"), from a bentoLiParseMessages record plus the
// conversation's COUNTERPARTS (array, self excluded), group flag and chip. Null for an empty body. Its id is stable
// across re-observations and distinct per message (bentoLiIdSeed, bentoLiMarkTwins). The row contract:
//   from_name    : "LinkedIn" for a line LinkedIn itself wrote, "me" when Scott sent it, else the sender's real display name (msg.senderName, mapped
//                  from the sender id) -- NOT the counterpart list.
//   from_address : "self" for Scott's own message, else "".
//   to (to_line) : the counterparts joined (self excluded), or "me" when there are none.
function bentoLiMessageRow(msg, counterparts, group, chip) {
  if (!msg || !msg.cid) return null;
  var body = bentoLiShownText(msg);
  if (!body) return null;
  // Skip Scott's own bubble while it is still SENDING: the optimistic render (no settled "msg_message" urn
  // and no deliveredAt) and the real sent bubble that replaces it carry different timestamps, so they would
  // store as two rows -- the a2874 duplicate. The web shows a "Sending…" bubble meanwhile (bentoPendingToShow),
  // reconciled away once the settled bubble is harvested. A delivered or urn-bearing bubble is never skipped,
  // so a genuinely sent message is never dropped (Messenger does the same: a just-sent bubble has no id yet).
  var settled = !!(msg.urn && msg.urn.indexOf("msg_message") >= 0);
  if (msg.outgoing && !settled && !msg.delivered) return null;
  var cps = Array.isArray(counterparts) ? counterparts : [];
  var row = bentoLiRow({
    cid: msg.cid,
    prefix: "M",
    idSeed: bentoLiIdSeed(msg) + (msg.twin ? "\x1f" + msg.ms : ""),
    from_name: msg.system ? "LinkedIn" : msg.outgoing ? "me" : (msg.senderName || ""),
    from_address: msg.outgoing && !msg.system ? "self" : "",
    to: cps.length ? cps.join(", ") : "me",
    subject: msg.subject || bentoLiFirstLineOf(body) || (cps.length ? cps[0] : "") || bentoLiToSnippet(body),
    group: !!group,
    chip: chip,
    reply_to: msg.replyTo,
    reactions: msg.reactions,
    snippet: bentoLiToSnippet(body),
    body_text: body,
    ts: msg.ts,
    date: bentoLiDateFromTs(msg.ts)
  });
  // A file's address changes each time LinkedIn is asked, so a file goes by the message it is on.
  if (msg.files && msg.files.length) {
    row.files = msg.files.map(function (file, i) { return Object.assign({ id: row.source_message_id + "_" + i }, file); });
  }
  return row;
}

// A phrase platform search (S19) is capped so a common phrase can't pull a huge slice of the account, mirroring
// Gmail's GMAIL_SEARCH_MAX. When the hits fill to the cap the result rides back "truncated", the same as Gmail.
var LINKEDIN_SEARCH_MAX = 100;

// Whether a stored message's shown text contains the phrase. Compared WITHOUT spaces and case, like the rest of
// this file (bentoLiLetters): a line break in a bubble can come back as no character at all, and LinkedIn's own
// search is case-insensitive. An empty phrase matches nothing (the handler already answers that synchronously).
function bentoLiTextMatches(body, phrase) {
  var needle = bentoLiLetters(phrase);
  return !!needle && bentoLiLetters(body).indexOf(needle) >= 0;
}

// The hits for a phrase search, as ingest rows. Every stored message whose SHOWN text contains the phrase is built
// through the normal row-builder (bentoLiMessageRow), using its conversation's counterparts/group/chip, so a search
// row is shaped EXACTLY as the ordinary scrape's -- the server dedups them against the window Bento already holds.
// A message whose conversation isn't known is skipped: its counterparts are unknown, so a row would read as a note
// to himself. Capped at ``cap`` with ``truncated`` set only when a FURTHER valid match exists beyond the cap -- so
// exactly ``cap`` matches and no more reports truncated:false (nothing was cut), matching the Messenger rule rather
// than over-reporting at exactly-cap. ``records`` are expected already carrying senderName/outgoing and twin marks,
// as the scrape sets them, so an id is stable across a scrape and a search. Pure and node-testable.
function bentoLiSearchHits(records, phrase, convById, cap) {
  var rows = [];
  var truncated = false;
  var limit = cap || LINKEDIN_SEARCH_MAX;
  var map = convById || {};
  var list = Array.isArray(records) ? records : [];
  for (var i = 0; i < list.length; i++) {
    var record = list[i];
    if (!bentoLiTextMatches(bentoLiShownText(record), phrase)) continue;
    var conv = map[record.cid];
    if (!conv) continue;
    var row = bentoLiMessageRow(record, conv.counterparts, conv.group, bentoLiChip(conv));
    if (!row) continue;
    if (rows.length >= limit) { truncated = true; break; } // a genuine (cap+1)th match exists -> truncated
    rows.push(row);
  }
  return { rows: rows, truncated: truncated };
}

// The people in one answer of LinkedIn's search on its New message form, as {id, name, headline, connected}, in its
// order. Group chats and Scott himself are left out. LinkedIn lets him write only to a connection ("Name • 1st");
// for anyone else it offers Premium instead of a message box.
function bentoLiParsePeople(json, selfId) {
  var people = [];
  bentoLiWalk(json, function (node) {
    var shown = node.targetEntityViewModel;
    if (!shown || node.type === "GROUP_THREADS") return;
    var entity = shown.entity || {};
    var id = bentoLiMemberIdFromUrn(entity["*profile"] || bentoLiOwnUrn(entity.profile));
    var title = /^(.*?)(?:\s*\u2022\s*(\S+))?$/.exec(bentoLiTextOf(shown.title).replace(/\s+/g, " ").trim());
    if (!id || id === selfId || !title[1] || people.some(function (p) { return p.id === id; })) return;
    people.push({ id: id, name: title[1], headline: bentoLiTextOf(shown.subtitle), connected: title[2] === "1st" });
  });
  return people;
}

// The content-free "linkedin-scrape" diagnostic: counts and flags only, never a name, message text or URN.
// ``observed`` counts the payloads of each kind heard so far; ``newerRows`` the conversations whose latest line
// only the drawn list told, so a realtime stream that stops being heard shows. ``postsNamed`` of the shared ``posts``
// held have their author: none, with posts on screen, means LinkedIn changed how it draws them.
function bentoLiScrapeDiag(d) {
  var diag = { type: "linkedin-scrape" };
  ["conversations", "messages", "unread", "newerRows", "posts", "postsNamed", "parseFailures"].forEach(function (k) { diag[k] = d[k] || 0; });
  for (var kind in d.observed || {}) diag["heard_" + kind] = d.observed[kind];
  for (var error in d.unreadable || {}) diag["unreadable_" + error] = d.unreadable[error];
  diag.sawSelfId = !!d.sawSelfId;
  diag.selfProven = !!d.selfProven;
  return diag;
}

// Words compared without spaces: a line break in a box or a bubble can come back as no character at all.
function bentoLiLetters(s) {
  return String(s || "").replace(/\s+/g, "").toLowerCase();
}

// Whether a list row's clock time ("2:47 PM" or "14:47"), which LinkedIn shows for today only, could be ``ts``.
function bentoLiLabelFits(label, ts, now) {
  var words = String(label || "").replace(/\s+/g, " ").trim().toLowerCase();
  var clock = function (options) {
    return new Date(ts * 1000).toLocaleString("en-US", options).replace(/\s+/g, " ").toLowerCase();
  };
  return now - ts < 86400 && (words === clock({ hour: "numeric", minute: "2-digit" })
    || words === clock({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }));
}

// How the list may say that a message only had something attached ("Ann sent a photo", "You sent an attachment").
// Its exact wording hasn't been read off the live page.
var BENTO_LI_LIST_SAYS = /^(?:.{1,60} )?(?:sent|shared) (?:an? |\d+ )?(?:photo|image|picture|attachment|file|video|gif|voice message|link|post)s?\.?$/i;

/**
 * Bring the conversations up to date from the drawn list, for whatever the page's own data didn't tell: a
 * row's "Sponsored" label, a newer line than the one held, and a row that turned unread or read.
 *
 * A row carries no id, so it counts only when exactly one row and one conversation have that name. "Newer" is
 * a clock time (today's) the held line can't have, or words that changed since this row was last looked at. The unread
 * mark is trusted when it is there, and when it goes away again, never for being absent all along.
 *
 * @param {Object[]} convs  conversation records (bentoLiParseConversations); changed in place
 * @param {Array<{name: string, snippet: string, time: string, pill: string, unread: boolean}>} rows
 * @param {Object} seen  what each row last showed, by conversation id; kept between calls by the caller
 * @param {number} now  epoch seconds
 * @returns {number} how many conversations had a newer line in the list
 */
function bentoLiFollowRows(convs, rows, seen, now) {
  function byName(list) {
    var map = Object.create(null);
    list.forEach(function (x) {
      var key = bentoLiLetters(x.name);
      map[key] = map[key] === undefined ? x : null; // two of a name: neither can be told apart
    });
    return map;
  }
  var named = byName(rows);
  var ours = byName(convs);
  var newer = 0;
  convs.forEach(function (conv) {
    var key = bentoLiLetters(conv.name);
    var row = key && ours[key] && named[key];
    if (!row) return;
    if (row.pill && !conv.type) conv.type = row.pill;
    var words = row.snippet;
    var own = /^You:\s/.test(words);
    var speaker = (words.match(/^([^:]{1,60}):\s/) || [])[1] || "";
    var sayer = conv.counterparts.filter(function (n) { return n === speaker || n.split(" ")[0] === speaker; })[0];
    if (own || sayer) words = words.replace(/^[^:]+:\s+/, "");
    var was = seen[conv.id] || (seen[conv.id] = { row: row.snippet, unread: false });
    var letters = bentoLiLetters(words);
    var held = bentoLiLetters(bentoLiWithoutLabels(conv.snippet));
    // The list leaves out what is attached beside words, and describes what came without any in its own (a2913): any
    // wording at the time of that message is taken for it, once, as the next one could be a new line.
    var told = was.told && was.told.ts === conv.ts ? was.told.row : row.snippet;
    var describes = conv.snippet && !held && (BENTO_LI_LIST_SAYS.test(words)
      || (told === row.snippet && bentoLiLabelFits(row.time, conv.ts, now)));
    if (describes) was.told = { ts: conv.ts, row: row.snippet };
    var same = !letters || describes || bentoLiLetters(conv.snippet).slice(0, 40) === letters.slice(0, 40)
      || (!!held && held.slice(0, 40) === letters.slice(0, 40));
    if (same) {
      delete was.line;
    } else if (was.row !== row.snippet || (/^\d/.test(row.time) && !bentoLiLabelFits(row.time, conv.ts, now))) {
      was.line = { snippet: words, outgoing: own, senderName: own ? "" : sayer || conv.counterparts[0] || conv.name, ts: now };
    }
    was.row = row.snippet;
    if (was.line && !(conv.ts > was.line.ts)) {
      newer++;
      conv.snippet = was.line.snippet;
      conv.outgoing = was.line.outgoing;
      conv.senderName = was.line.senderName;
      conv.ts = was.line.ts;
    }
    if (row.unread) conv.unread = true;
    else if (was.unread) conv.unread = false;
    was.unread = was.unread || row.unread;
  });
  return newer;
}

(function () {
  "use strict";

  // Pure-helper require under node (tests) skips all browser wiring.
  if (typeof window === "undefined") return;
  // Needs common.js. The flag names the Bento copy this script started under: a second injection into a live page
  // does nothing, and one after an extension reload (a new Bento) starts fresh.
  if (!window.Bento || window.__bentoLinkedinStarted === window.Bento) return;
  window.__bentoLinkedinStarted = window.Bento;

  var Bento = window.Bento;

  // What the page's data has said so far this session. Bounded: the oldest go first, and each was handed to Bento
  // when it arrived. A batch, conversations included, stays under common.js's MAX_ROWS.
  var MAX_MESSAGES = 5000;
  var BATCH_HEARD = 90; // the messages last heard of
  var BATCH_OLDEST = 40; // the oldest drawn, so the history walk can have a page sent again that Bento lost
  var MAX_CONVERSATIONS = 60;
  // Attachment images in the open conversation, captured to /api/media (S14). Only images where
  // LinkedIn keeps them (LINKEDIN_CDN) are capturable; the gate (Bento.photoSrc) also takes blob:/data:, nothing else.
  var LINKEDIN_MAX_PHOTOS_PER_MSG = 6;
  var LINKEDIN_MAX_PHOTOS_PER_BATCH = 24;
  var LINKEDIN_MAX_PHOTO_BYTES = 2 * 1024 * 1024;
  var LINKEDIN_MAX_FILE_BYTES = 25 * 1024 * 1024; // the server keeps no larger one
  var LINKEDIN_FILE_TIMEOUT_MS = 30 * 1000;
  var liPhotoRefsByUrn = {}; // this pass's attachment imgs, keyed by event urn (remapped to source_message_id below)
  var liPhotoRefs = {}; // source_message_id -> [img], the shape Bento.enrichPhotos reads
  var liPhotosSkipped = 0; // images in a bubble whose origin isn't capturable, for the counts-only diag
  var convNodes = Object.create(null); // conversation id -> its node, newest facts merged in
  var messages = new Map(); // message urn -> record, in the order last heard of
  var names = Object.create(null); // member id -> display name
  var latest = Object.create(null); // conversation id -> its newest message record
  var created = []; // {n, cid, letters} for the last messages LinkedIn confirmed creating in this tab
  var createdCount = 0; // how many it ever did, each one's ``n``
  var CREATED_KEPT = 20;
  var changes = []; // {n, verb, category, names} for the last changes to conversations LinkedIn accepted in this tab
  var changeCount = 0; // how many it ever did, each one's ``n``
  var CHANGES_KEPT = 20;
  var rowsSeen = Object.create(null); // for bentoLiFollowRows
  var placesTold = Object.create(null); // for bentoLiPlaceNews
  var selfId = "";
  var selfProven = false; // from the page itself, not the best guess
  var observed = { conversations: 0, messages: 0, mailboxCounts: 0, realtime: 0, created: 0, marked: 0, people: 0 };
  var searching = false; // Bento's own search has the list's place
  var searchAnswers = []; // what LinkedIn answered to it
  var searchLateUntil = 0; // an answer until then is still to Bento's last search
  var peopleFound = null; // {n, keyword, people} of the last people search LinkedIn answered, ``n`` counting them
  var parseFailures = 0;
  var keyDiagSent = false;

  function openConvId() {
    return bentoLiConvIdFromHref(location.pathname || "");
  }

  // Every message box on the page, in the open conversation and in any other chat window.
  function composers() {
    return Array.prototype.filter.call(
      document.querySelectorAll("form.msg-form .msg-form__contenteditable[contenteditable='true']"),
      function (box) { return box.offsetParent !== null; }
    );
  }

  function hearMessages(json, kind) {
    bentoLiParseMessages(json, selfId, names).forEach(function (record) {
      if (kind === "created") {
        // The answer to his own send is proof that it went, and nothing more. Its time runs about a quarter second
        // behind the one the page's own data gives the same message, and keeps, and a message's id is made from its
        // time: filed from here too, one send was stored twice whenever a second passed between them (a2934). The page's
        // stream names the message in the same moment. It doesn't always repeat where it was sent, and with
        // another chat window on the page it could be from there.
        var cid = record.cid || (composers().length > 1 ? "" : openConvId());
        created.push({ n: ++createdCount, cid: cid, letters: bentoLiLetters(record.body) });
        if (created.length > CREATED_KEPT) created.shift();
        return;
      }
      if (!record.cid) return;
      var key = record.urn || record.cid + record.ts + record.body;
      var had = messages.get(key);
      if (had && record.reactions === undefined) record.reactions = had.reactions;
      if (had && had.post && record.post) record.post = had.post;
      if (had) record.picturesDrawn = had.picturesDrawn;
      // Heard again without what was attached: the same message, so it keeps its words, and its id with them (a2913).
      if (had && had.body !== record.body && had.body.indexOf(record.body + "\n[") === 0 && bentoLiWithoutLabels(had.body) === record.body) {
        record.body = had.body;
        record.pictures = had.pictures;
        record.files = had.files;
      }
      messages.delete(key);
      messages.set(key, record);
      var last = latest[record.cid];
      if (last && last.ts > record.ts) return;
      latest[record.cid] = record;
      var conv = convNodes[record.cid];
      if (kind === "realtime" && conv && !had && record.senderId && record.senderId !== selfId && openConvId() !== record.cid) {
        conv.unreadCount = Math.max(1, conv.unreadCount || 0);
      }
    });
    while (messages.size > MAX_MESSAGES) messages.delete(messages.keys().next().value);
  }

  // His own change to conversations, accepted by LinkedIn: {url, body}. A read mark is {entities: {<conversation urn>:
  // {patch: {$set: {read}}}}}; archiving adds the category ARCHIVE to the conversationUrns, and moving back removes it.
  function hearChange(call) {
    var body = JSON.parse(call.body || "{}");
    var entities = body.entities || {};
    for (var urn in entities) {
      var marked = convNodes[bentoLiThreadIdFromUrn(urn)];
      var set = ((entities[urn] || {}).patch || {}).$set || {};
      if (marked && typeof set.read === "boolean") bentoLiMergeConversation(marked, { read: set.read, unreadCount: set.read ? 0 : 1 });
    }
    if (body.entities) return;
    var verb = (/[?&]action=(\w+)/.exec(call.url) || [])[1] || "";
    changes.push({ n: ++changeCount, verb: verb, category: body.category || "", names: decodeURIComponent(call.url) + " " + call.body });
    if (changes.length > CHANGES_KEPT) changes.shift();
    if (verb !== "addCategory" && verb !== "removeCategory") return;
    (body.conversationUrns || []).forEach(function (each) {
      var conv = convNodes[bentoLiThreadIdFromUrn(each)];
      if (!conv) return;
      var others = (conv.categories || []).filter(function (c) { return c !== body.category; });
      if (verb === "addCategory") others.push(body.category);
      else if (body.category === "ARCHIVE" && others.indexOf("INBOX") < 0) others.push("INBOX"); // where moving it back puts it
      conv.categories = others;
    });
  }

  // Whether LinkedIn accepted this change to this conversation after the first ``since`` changes. Its call to delete
  // one isn't known by name: any change to it that isn't a mark or a category will do.
  function accepted(verb, cid, since) {
    return changes.some(function (c) {
      if (c.n <= since || c.names.indexOf(cid) < 0) return false;
      if (verb === "delete") return !/Category$/.test(c.verb);
      return c.category === "ARCHIVE" && c.verb === (verb === "archive" ? "addCategory" : "removeCategory");
    });
  }

  // Only same-window messages carrying our tag are accepted; one that doesn't parse is counted, never thrown.
  window.addEventListener("message", function (e) {
    var d = e.data;
    if (e.source !== window || !d || d.bento !== "bento-li-gql" || observed[d.kind] === undefined) return;
    observed[d.kind]++;
    if (d.kind === "mailboxCounts") return;
    var json;
    try {
      json = JSON.parse(d.body);
      if (d.kind === "marked") hearChange(json);
      if (d.kind === "people") peopleFound = { n: observed.people, keyword: json.keyword, people: bentoLiParsePeople(JSON.parse(json.answer), selfId) };
    } catch (err) {
      void err;
      parseFailures++;
      return;
    }
    if (d.kind === "people") return; // nothing to file: only Bento's new message asks for it
    if (d.kind !== "marked") {
      if (!selfProven) {
        var sure = bentoLiSelfIdFromDistance(json);
        selfId = sure || selfId || bentoLiResolveSelfId(json);
        selfProven = !!sure;
      }
      var more = bentoLiMemberNameMap(json);
      for (var id in more) names[id] = bentoLiBetterName(names[id], more[id]);
      // The answer to Bento's search lists conversations like any other, but each with the message that MATCHED instead
      // of its latest. Kept apart: filed with the list, one from years ago would pass for a recent one, and its matching
      // message for its latest. A search that found nothing is answered too, with an empty list (a2968).
      if ((searching || Date.now() < searchLateUntil) && Object.keys(json.data || {}).some(function (k) { return /BySearchCriteria$/.test(k); })) {
        searchAnswers.push(json);
        return;
      }
      bentoLiWalk(json, function (node) {
        if (bentoLiOwnUrn(node).indexOf("msg_conversation") < 0) return;
        var cid = bentoLiThreadIdFromUrn(bentoLiOwnUrn(node));
        if (cid) convNodes[cid] = bentoLiMergeConversation(convNodes[cid] || {}, node);
      }, "renderContent");
      hearMessages(json, d.kind);
      if (!keyDiagSent && d.kind === "messages") {
        // Once a session: the names of the fields that hold reactions, labels and categories, never a value, so
        // a change in LinkedIn's schema shows in the log. The server logs only a diag's top-level key names.
        keyDiagSent = true;
        var keys = { type: "linkedin-keys" };
        var paths = bentoLiKeyPaths([json, Object.values(convNodes)], ["reaction", "typetext", "categor", "bodyrenderformat"], false, 40);
        for (var p in paths) keys["at_" + p.replace(/[^A-Za-z0-9]+/g, "_")] = true;
        sendDiag(keys);
      }
    }
    Bento.syncNow({});
  }, false);

  function shown(root, selector) {
    return Bento.text(Bento.q(root, selector)).replace(/\s+/g, " ");
  }

  // Whether the page is on a search, Bento's or Scott's own, whose results have the place of the conversations.
  function onSearch() {
    return /[?&]searchTerm=/.test(location.search || "");
  }

  // The conversation list as drawn. The unread mark's class is a best guess, which bentoLiFollowRows allows for. None
  // while a search is drawn there: its rows show the message that matched, which would read as a new one. Only
  // ``found`` asks for those.
  function listRows(found) {
    if (!found && (searching || onSearch())) return [];
    var items = Array.prototype.filter.call(document.querySelectorAll("li.msg-conversation-listitem"), function (li) { return !window.BentoLinkedin.floating(li); });
    return items.map(function (li) {
      return {
        name: shown(li, '[class*="msg-conversation-card__participant-names"]'),
        snippet: shown(li, '[class*="msg-conversation-card__message-snippet"]'),
        time: shown(li, '[class*="msg-conversation-card__time-stamp"]'),
        pill: shown(li, '[class*="msg-conversation-card__pill"]'),
        unread: !!Bento.q(li, '[class*="--unread"], [class*="unread-count"]'),
        link: Bento.q(li, ".msg-conversation-listitem__link")
      };
    });
  }

  // The bubbles drawn in ``root``, or anywhere on the page: {el, urn, own, reactions}. ``el`` holds the bubble and
  // its reactions.
  function bubbles(root) {
    return Array.prototype.map.call((root || document).querySelectorAll(".msg-s-event-listitem[data-event-urn]"), function (item) {
      var el = item.closest("li") || item;
      return {
        el: el,
        item: item,
        urn: Bento.attr(item, "data-event-urn"),
        own: !item.classList.contains("msg-s-event-listitem--other"),
        reactions: Array.prototype.map.call(
          el.querySelectorAll('.msg-reactions-reaction-summary-presenter__container [class*="__pill-container"]'), readPill
        ).filter(function (r) { return r.emoji; })
      };
    });
  }

  function readPill(li) {
    var words = Bento.text(li);
    var mine = '[class*="__pill--viewer-reacted"]';
    var button = Bento.q(li, "button") || li;
    return {
      emoji: (words.match(/\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|\p{Emoji_Modifier})*/u) || [""])[0],
      count: parseInt((words.match(/\d+/) || ["1"])[0], 10),
      mine: li.matches(mine) || !!Bento.q(li, mine),
      // Who reacted, read-only (a2878): the pill's accessible name/title lists the reactors (e.g.
      // "\uD83D\uDC4D Ann Lee, Bob Ng" or "Ann Lee and Bob Ng reacted with \uD83D\uDC4D"). [] when it names nobody.
      reactors: bentoLiReactorsFrom(Bento.attr(button, "aria-label") || Bento.attr(button, "title") || Bento.attr(li, "title")),
      button: button
    };
  }

  // Take in what a bubble's card says of the post it shares. It is drawn some time after the message; a part it
  // doesn't show leaves what is known. Returns whether it told anything new.
  function readPost(record, bubble) {
    if (!record.post) return false;
    // innerText keeps the line breaks apart, which are <br> with no text of their own.
    var words = function (el) { return el ? String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim() : ""; };
    var title = Bento.q(bubble.item, ".update-components-actor__title");
    // The name is there twice, the second time for screen readers only.
    var names = title ? Array.prototype.filter.call(title.querySelectorAll("span"), function (s) {
      return !s.closest(".visually-hidden") && !Bento.q(s, "span") && words(s);
    }) : [];
    var card = {
      url: bentoLiPostUrl(Bento.attr(Bento.q(bubble.item, 'a[href*="/feed/update/"]'), "href")),
      author: words(names[0]),
      words: words(Bento.q(bubble.item, ".update-components-update-v2__commentary"))
    };
    var news = false;
    for (var part in card) {
      if (!card[part] || card[part] === record.post[part]) continue;
      record.post[part] = card[part];
      news = true;
    }
    return news;
  }

  // What the drawn bubbles settle: which sender is Scott (LinkedIn marks everyone else's), the post one shares, and
  // the reactions on each, which can change with no new data for the message itself.
  function readBubbles() {
    var his = Object.create(null);
    var drawn = bubbles();
    drawn.forEach(function (b) {
      var record = messages.get(b.urn);
      if (!record) return;
      // Attachment images drawn in this bubble, captured to /api/media (S14). Every image in the message's
      // own content is taken EXCEPT a sender avatar or presence glyph (those sit in the profile/link block),
      // gated by Bento.photoSrc so only an image in LINKEDIN_CDN (or an inline blob/data URL) is kept.
      var imgs = [];
      Array.prototype.forEach.call(b.item.querySelectorAll("img"), function (img) {
        if (img.closest('[class*="profile-picture"], [class*="presence-entity"], .msg-s-event-listitem__link')) return;
        if (Bento.photoSrc(img, LINKEDIN_CDN)) imgs.push(img);
        else liPhotosSkipped++;
      });
      if (imgs.length) {
        liPhotoRefsByUrn[b.urn] = imgs;
        record.picturesDrawn = Math.max(record.picturesDrawn || 0, imgs.length);
      }
      if (b.own && !record.system && record.senderId) his[record.senderId] = true;
      var news = readPost(record, b);
      var before = record.reactions;
      if (b.reactions.length || before) {
        record.reactions = b.reactions.length ? JSON.stringify(b.reactions.map(function (r) {
          // Shape {emoji, count, mine?, reactors?}; reactors are the names the pill exposed, read-only (a2878).
          var out = { emoji: r.emoji, count: r.count };
          if (r.mine) out.mine = true;
          if (r.reactors && r.reactors.length) out.reactors = r.reactors;
          return out;
        })) : "";
      }
      if (record.reactions === before && !news) return;
      messages.delete(b.urn); // news of it: to the end, among those sent
      messages.set(b.urn, record);
    });
    var ids = Object.keys(his);
    if (!selfProven && ids.length === 1 && drawn.some(function (b) { return !b.own; })) {
      selfId = ids[0];
      selfProven = true;
    }
  }

  // A conversation whose people aren't known yet waits: filed without them it would read as a note to himself.
  function conversations() {
    var list = bentoLiParseConversations(Object.keys(convNodes).map(function (id) { return convNodes[id]; }), selfId, names, latest)
      .filter(function (c) { return c.ts !== null && (c.name || c.alone); });
    list.sort(function (a, b) { return b.ts - a.ts; });
    return list.slice(0, MAX_CONVERSATIONS);
  }

  // Add-only inbox-truth: post the conversation ids seen so each appears in Bento's inbox. NEVER a removal
  // pass: the list comes a page at a time, so an id absent from it may simply not have been asked for. One leaves the
  // inbox only by ``places``, when LinkedIn itself says it is archived.
  function postInboxTruth(ids, places, observedAt) {
    chrome.runtime.sendMessage(
      // view "inbox": this reads LinkedIn's own messaging list; a conversation's archived/spam placement
      // rides in ``places`` rather than being a separate folder the read navigated to (a2985). observed_at is
      // the read's start; the worker forwards it and adds sent_at.
      { type: "BENTO_INBOX_TRUTH", account: LINKEDIN_ACCOUNT, source: "linkedin", ids: ids, places: places,
        complete: false, removals: false, observed_at: observedAt, view: "inbox" },
      function () { void chrome.runtime.lastError; }
    );
  }

  // The authoritative placement sweep post (a2892): the BARE conversation ids of the in-inbox list, so the server
  // -- LinkedIn's descriptor declares placement.authoritative_sweep -- brings back any chat now back in the list
  // and drops any inbox thread this read did not see, bounded by ``floor`` (the oldest drawn conv, epoch seconds)
  // since the walk cannot prove it reached LinkedIn's bottom (``complete`` is always false). It MUST be a SEPARATE
  // message from postInboxTruth: the server returns early on an authoritative_threads post, so this carries NO
  // ids/places or they would skip the id-membership and places passes.
  function postAuthoritativeThreads(convIds, complete, floor, observedAt) {
    var payload = {
      type: "BENTO_INBOX_TRUTH", account: LINKEDIN_ACCOUNT, source: "linkedin",
      authoritative_threads: convIds, complete: complete,
      // Same read as postInboxTruth above: the inbox list, stamped with the read's start (a2985).
      observed_at: observedAt, view: "inbox"
    };
    if (floor !== null) payload.floor = floor;
    chrome.runtime.sendMessage(payload, function () { void chrome.runtime.lastError; });
  }

  function sendDiag(diag) {
    chrome.runtime.sendMessage({ type: "BENTO_DIAG", diag: diag }, function () { void chrome.runtime.lastError; });
  }

  // One batch: a row per conversation, and every message still held (common.js sends only what changed).
  function scrapeLinkedin() {
    // observed_at: this read's start, before we read the page's loaded conversation data (a2985).
    var observedAt = Bento.observedAt(Date.now());
    liPhotoRefsByUrn = {}; // rebuilt from the open conversation each pass; readBubbles fills it (S14)
    liPhotoRefs = {};
    liPhotosSkipped = 0;
    readBubbles();
    var convs = conversations();
    var newerRows = bentoLiFollowRows(convs, listRows(), rowsSeen, Math.floor(Date.now() / 1000));
    var convById = Object.create(null);
    var rows = convs.map(function (c) {
      convById[c.id] = c;
      return bentoLiConversationRow(c);
    });
    var unread = convs.filter(function (c) { return c.unread; }).length;
    var oldest = bubbles().map(function (b) { return messages.get(b.urn); }).filter(Boolean)
      .sort(function (a, b) { return a.ts - b.ts; }).slice(0, BATCH_OLDEST);
    bentoLiMarkTwins(Array.from(messages.values()));
    new Set(oldest.concat(Array.from(messages.values()).slice(-BATCH_HEARD))).forEach(function (record) {
      var conv = convById[record.cid];
      if (!conv) return; // who it is with isn't known yet
      record.senderName = names[record.senderId] || record.senderName;
      record.outgoing = !!selfId && record.senderId === selfId;
      var row = bentoLiMessageRow(record, conv.counterparts, conv.group, bentoLiChip(conv));
      if (!row) return; // a still-sending own bubble is not stored yet (a2874)
      record.smid = row.source_message_id;
      // The row goes again once its picture is drawn, as the one named by the data may not have come (a2913).
      if (record.pictures.length || record.picturesDrawn) row.pictures = record.pictures.length + "/" + (record.picturesDrawn || 0);
      rows.push(row);
    });
    var posts = Array.from(messages.values()).filter(function (m) { return m.post; });
    sendDiag(bentoLiScrapeDiag({
      posts: posts.length, postsNamed: posts.filter(function (m) { return m.post.author; }).length, conversations: convs.length, messages: messages.size, unread: unread, newerRows: newerRows, observed: observed,
      sawSelfId: !!selfId, selfProven: selfProven, parseFailures: parseFailures, unreadable: bentoLiWalk.failures
    }));
    var inboxIds = bentoLiInboxIds(convs, openConvId());
    var places = bentoLiPlaceNews(convs, placesTold);
    if (inboxIds.length || Object.keys(places).length) postInboxTruth(inboxIds, places, observedAt);
    // Authoritative placement sweep (a2892), a SEPARATE post from the id-membership one above. The list accrues
    // from observed payloads and this read cannot prove it reached LinkedIn's bottom, so complete is always false
    // and the floor keeps the partial read safe (it sweeps only within the drawn span).
    var sweepIds = bentoLiInboxConvIds(convs);
    var removalFloor = bentoLiRemovalFloor(convs);
    var sweepComplete = false;
    if (bentoLiShouldSweep(sweepIds, sweepComplete, removalFloor)) {
      postAuthoritativeThreads(sweepIds, sweepComplete, removalFloor, observedAt);
    }
    // Re-key this pass's attachment images from event urn to source_message_id (set on each record in the
    // loop above), the shape Bento.enrichPhotos reads; a record with no row this pass simply has no smid. A picture
    // that isn't drawn, as in a conversation nobody has open, goes by the address in the message's data (a2913).
    messages.forEach(function (record, urn) {
      var refs = liPhotoRefsByUrn[urn] || record.pictures.map(function (url) { return { src: url }; });
      if (record.smid && refs.length) liPhotoRefs[record.smid] = refs;
    });
    return { account: LINKEDIN_ACCOUNT, account_name: LINKEDIN_ACCOUNT_NAME, messages: rows };
  }

  // For linkedin-actions.js, in this same isolated world.
  window.BentoLinkedin = {
    openConvId: openConvId,
    conversations: conversations,
    listRows: listRows,
    searching: function () { return searching; },
    // The conversations LinkedIn answered a search with, as its last answer has them: {id, name, people, unread, began}.
    // ``began`` is when it was started, in seconds. Unread is LinkedIn's own word, which opening one would take away.
    searchResults: function () {
      var found = Object.create(null);
      searchAnswers.forEach(function (json) {
        var nodes = Object.create(null);
        bentoLiWalk(json, function (node) { nodes[bentoLiThreadIdFromUrn(bentoLiOwnUrn(node))] = node; }, "messages");
        bentoLiParseConversations(json, selfId, names).forEach(function (c) {
          var node = nodes[c.id] || {};
          found[c.id] = { id: c.id, name: c.name, people: c.counterparts, unread: node.read === false || node.unreadCount > 0, began: bentoLiMsToSeconds(node.createdAt) };
        });
      });
      return Object.keys(found).map(function (id) { return found[id]; });
    },
    // Opens those and resolves {whole, home, at}; linkedin-actions.js, which can, puts its own here.
    readResults: function () { return Promise.resolve({ whole: {} }); },
    // Whether no other job has this tab; linkedin-actions.js, which runs them, puts its own here.
    yieldTab: function () { return true; },
    // The shared bgTick-paced poll: resolve what ``look`` finds, asking every ~400ms, or null after ``ms``.
    // linkedin-actions.js drives its mutations through this same helper so the two files keep one poll (a2865).
    until: liUntil,
    // LinkedIn's Messaging window floats over the page with a list and chats of its own, under the same class names.
    floating: function (el) {
      var around = el.closest('[class*="msg-overlay"]');
      return !!around && around.tagName !== "BODY" && around.tagName !== "HTML";
    },
    composers: composers,
    bubbles: bubbles,
    created: created,
    createdCount: function () { return createdCount; },
    peopleFound: function () { return peopleFound; },
    accepted: accepted,
    changeCount: function () { return changeCount; },
    knows: function (cid) { return !!convNodes[cid]; },
    forget: function (cid) { delete convNodes[cid]; },
    timeOf: function (urn) { return messages.has(urn) ? messages.get(urn).ts : Infinity; },
    conversationOf: function (urn) { return messages.has(urn) ? messages.get(urn).cid : ""; },
    messagesIn: function (cid) { return Array.from(messages.values()).filter(function (m) { return m.cid === cid; }); }
  };

  // Attach captured attachment-image bytes to the rows about to be sent (S14). LinkedIn has no mention or
  // link rewriting to do first, so this is the photo pass alone; it always resolves, so a capture failure
  // never drops the batch, and a re-walk re-runs it so a stored message picks up its media (idempotent).
  function enrichLinkedin(rows) {
    return Bento.enrichPhotos(rows, {
      refs: liPhotoRefs,
      mediaId: bentoLiMediaId,
      maxPerMsg: LINKEDIN_MAX_PHOTOS_PER_MSG,
      maxPerBatch: LINKEDIN_MAX_PHOTOS_PER_BATCH,
      maxBytes: LINKEDIN_MAX_PHOTO_BYTES,
      cdn: LINKEDIN_CDN,
      credentials: "same-origin", // its image servers are another site, so they still get no cookie
      diagType: "linkedin-photos",
      skipped: liPhotosSkipped,
    });
  }

  // ---- Files (a2924) -----------------------------------------------------------------------------------------
  // The worker asks for the contents of one file Bento wants, and is answered {data} in base64, or {error}. Fetched here
  // because the address is this page's own site, so LinkedIn sees the tab it already knows; its file servers, like any
  // other site, get no cookie. Signed out, LinkedIn answers with a page instead of the file.
  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "BENTO_LI_FILE") return undefined;
    var file = message.file || {};
    var asked = bentoLiFileUrl(file.url)
      ? fetch(file.url, { credentials: "same-origin", signal: AbortSignal.timeout(LINKEDIN_FILE_TIMEOUT_MS) })
      : Promise.reject(new Error("not a LinkedIn file"));
    asked.then(function (res) {
      if (!res.ok) throw new Error("HTTP " + res.status);
      var page = /^text\/html/i.test(res.headers.get("content-type") || "") && !/^text\/html/i.test(file.mime || "");
      if (page || !bentoLiFileUrl(res.url)) throw new Error("LinkedIn answered with a page");
      return res.arrayBuffer();
    }).then(function (buffer) {
      var bytes = new Uint8Array(buffer);
      if (bytes.length > LINKEDIN_MAX_FILE_BYTES) throw new Error("too big");
      var text = "";
      for (var i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      sendResponse({ data: btoa(text) });
    }).catch(function (err) { sendResponse({ error: String((err && err.message) || err) }); });
    return true; // async response
  });

  // ---- Platform phrase search (S19) --------------------------------------------------------------------------
  // Bento can reach LinkedIn messaging's OWN history -- messages older than this tab has already observed -- by
  // driving the page's own search box, READ-ONLY, exactly as the Gmail source runs Gmail's own list query. The answer
  // flows back through the same voyager observer as every other read, with no extra request of our own, but is kept
  // apart from the conversation list (searchAnswers). It names the conversations that match but rarely holds the
  // message that does, so those he has read are opened and gone through (readResults in linkedin-actions.js). The
  // matches are built into ingest rows through the normal row-builder, and the search is cleared.
  var SEARCH_WAIT_MS = 8 * 1000; // how long to wait for the page's own search results to be observed
  var SEARCH_SETTLE_MS = 600; // let a late result page land before scraping
  var SEARCH_CLEAR_MS = 3 * 1000; // for the page to take its results down again
  var SEARCH_LATE_MS = 30 * 1000; // how long an answer may still come after Bento stopped waiting for it
  var SEARCH_YIELD_MS = 20 * 1000; // for another of Bento's jobs in this tab to end
  var SEARCH_MODE_MS = 150 * 1000; // as long as the worker waits for a search

  function liWait(ms) {
    return Bento.bgTick(ms);
  }

  // Resolves what ``look`` finds, asking every STEP, or null after ``ms``.
  function liUntil(ms, look) {
    var deadline = Date.now() + ms;
    return (function ask() {
      var found = look();
      if (found) return Promise.resolve(found);
      if (Date.now() >= deadline) return Promise.resolve(null);
      return liWait(400).then(ask);
    })();
  }

  // LinkedIn messaging's own search box, drawn in this tab and not in its floating Messaging window. Seen live
  // with only a "Search messages" placeholder; the page draws a new one whenever a search starts or ends.
  function searchBox() {
    var boxes = Array.prototype.filter.call(
      document.querySelectorAll('input[aria-label*="Search messages"], input[placeholder*="Search messages"], input.msg-search-form__typeahead-input'),
      function (el) { return el.offsetParent !== null && !window.BentoLinkedin.floating(el); }
    );
    return boxes.length ? boxes[0] : null;
  }

  // Put ``phrase`` in the search box and press Enter, which searches, or with no words takes the results down. The
  // page acts on the key coming back UP and ignores the press alone (a2968). Nothing else is pressed.
  function typeSearch(box, phrase) {
    box.focus();
    box.value = phrase;
    box.dispatchEvent(new Event("input", { bubbles: true }));
    ["keydown", "keyup"].forEach(function (type) {
      box.dispatchEvent(new KeyboardEvent(type, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
    });
  }

  // Clear the search so the conversation list comes back: the tab is left as it was found. Left uncleared, the page
  // would also not run the same phrase again. READ-ONLY -- only the search box is touched, never a conversation, a
  // message, or any send/react/menu control.
  function clearSearch() {
    var box = searchBox(); // not the one typed into, which the page has replaced
    if (box) {
      typeSearch(box, "");
      if (box.blur) box.blur();
    }
    return liUntil(SEARCH_CLEAR_MS, function () { return !onSearch(); }).then(function () { return liWait(SEARCH_SETTLE_MS); });
  }

  // The matches among what LinkedIn answered and the messages this tab already holds.
  function searchHits(phrase) {
    var records = Array.from(messages.values());
    var convById = Object.create(null);
    conversations().forEach(function (c) { convById[c.id] = c; });
    var heard = new Set(messages.keys());
    searchAnswers.forEach(function (json) {
      bentoLiParseConversations(json, selfId, names).forEach(function (c) {
        if (!convById[c.id] && (c.name || c.alone)) convById[c.id] = c;
      });
      bentoLiParseMessages(json, selfId, names).forEach(function (record) {
        if (!record.cid || heard.has(record.urn)) return;
        heard.add(record.urn);
        records.push(record);
      });
    });
    records.forEach(function (record) {
      record.senderName = names[record.senderId] || record.senderName;
      record.outgoing = !!selfId && record.senderId === selfId;
    });
    bentoLiMarkTwins(records); // so a search row's id matches the scrape's for the same message
    return bentoLiSearchHits(records, phrase, convById, LINKEDIN_SEARCH_MAX);
  }

  // Drive the page's own search for ``phrase`` and scrape the matches into ingest rows, then restore the view. Without
  // an answer from LinkedIn the search never ran, and says so: it must not pass for "no matches" (a2968).
  function liSearch(phrase) {
    // Its results take the list's place, so it never runs beside a job that reads the list. The worker asks again.
    return liUntil(SEARCH_YIELD_MS, function () {
      return !searching && window.BentoLinkedin.yieldTab();
    }).then(function (free) {
      if (!free) return { rows: [], truncated: false, error: "busy" };
      var box = searchBox();
      if (!box) return { rows: [], truncated: false, error: "no search box" };
      searching = true;
      searchAnswers = [];
      var drawn = 0; // whether Chrome draws this tab, which one that isn't hidden may not be either
      requestAnimationFrame(function () { drawn = 1; });
      Bento.searchMode(SEARCH_MODE_MS);
      return Promise.resolve().then(function () {
        typeSearch(box, phrase);
        return liUntil(SEARCH_WAIT_MS, function () { return searchAnswers.length > 0; });
      }).then(function (answered) {
        if (!answered) return { rows: [], truncated: false, error: "LinkedIn didn't answer the search" };
        return liWait(SEARCH_SETTLE_MS).then(function () {
          return window.BentoLinkedin.readResults();
        }).then(function (read) {
          var hits = searchHits(phrase);
          sendDiag({ type: "linkedin-search", rows: hits.rows.length, opened: read.opened, older: read.older, tops: read.tops,
            hidden: document.hidden ? 1 : 0, drawn: drawn });
          // What Bento can't answer for: no match to show, and not read back to the start.
          var unchecked = window.BentoLinkedin.searchResults().filter(function (c) {
            return !read.whole[c.id] && !hits.rows.some(function (r) { return r.source_thread_id === c.id; });
          }).map(function (c) {
            return { name: c.name, url: "https://www.linkedin.com/messaging/thread/" + c.id + "/", unread: c.unread };
          });
          return { rows: hits.rows, truncated: hits.truncated, error: "", unchecked: unchecked, home: read.home, at: read.at };
        });
      }).finally(function () {
        searchLateUntil = Date.now() + SEARCH_LATE_MS;
        return Promise.resolve().then(clearSearch).finally(function () {
          Bento.searchMode(0);
          searching = false;
        });
      });
    });
  }

  // BENTO_SEARCH: Scott's exact phrase, reached through LinkedIn messaging's own search (the driver declares
  // search:{message:"BENTO_SEARCH"}). Strip embedded quotes so the phrase can't break the search, and trim; an empty
  // phrase is answered synchronously with nothing. A failure replies rows:[] with a short error -- NEVER the phrase --
  // so a failed search is told apart from a genuine no-match, and the worker is never left waiting out its timeout.
  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "BENTO_SEARCH") return undefined;
    var phrase = String(message.query == null ? "" : message.query).replace(/"/g, "").trim();
    if (!phrase) {
      sendResponse({ rows: [], truncated: false });
      return undefined; // sync reply: nothing to search
    }
    liSearch(phrase).then(sendResponse, function (err) {
      console.warn("Bento: LinkedIn search stopped", err && err.name); // the error, never the phrase
      sendResponse({ rows: [], truncated: false, error: "search failed" }); // always answer, or the worker waits forever
    });
    return true; // async response
  });

  Bento.start("linkedin", scrapeLinkedin, enrichLinkedin);
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    hash: bentoLiHash,
    mediaId: bentoLiMediaId,
    convIdFromHref: bentoLiConvIdFromHref,
    threadIdFromUrn: bentoLiThreadIdFromUrn,
    memberIdFromUrn: bentoLiMemberIdFromUrn,
    msToSeconds: bentoLiMsToSeconds,
    toSnippet: bentoLiToSnippet,
    firstLineOf: bentoLiFirstLineOf,
    reactorsFrom: bentoLiReactorsFrom,
    walk: bentoLiWalk,
    memberNameMap: bentoLiMemberNameMap,
    keyPaths: bentoLiKeyPaths,
    selfIdFromDistance: bentoLiSelfIdFromDistance,
    selfIdFromField: bentoLiSelfIdFromField,
    selfIdCommon: bentoLiSelfIdCommon,
    resolveSelfId: bentoLiResolveSelfId,
    counterparts: bentoLiCounterparts,
    latestMessageIn: bentoLiLatestMessageIn,
    mergeConversation: bentoLiMergeConversation,
    parseConversations: bentoLiParseConversations,
    parseMessages: bentoLiParseMessages,
    partsText: bentoLiPartsText,
    withoutLabels: bentoLiWithoutLabels,
    pictureUrls: bentoLiPictureUrls,
    postUrl: bentoLiPostUrl,
    shownText: bentoLiShownText,
    chip: bentoLiChip,
    conversationRow: bentoLiConversationRow,
    inInbox: bentoLiInInbox,
    inboxIds: bentoLiInboxIds,
    inboxConvIds: bentoLiInboxConvIds,
    removalFloor: bentoLiRemovalFloor,
    shouldSweep: bentoLiShouldSweep,
    placeNews: bentoLiPlaceNews,
    messageRow: bentoLiMessageRow,
    textMatches: bentoLiTextMatches,
    searchHits: bentoLiSearchHits,
    parsePeople: bentoLiParsePeople,
    row: bentoLiRow,
    scrapeDiag: bentoLiScrapeDiag,
    labelFits: bentoLiLabelFits,
    followRows: bentoLiFollowRows,
    letters: bentoLiLetters,
    LINKEDIN_ACCOUNT: LINKEDIN_ACCOUNT
  };
}
