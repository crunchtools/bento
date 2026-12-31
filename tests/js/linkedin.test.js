"use strict";

// Unit tests for the pure (DOM-free) exports of linkedin-content.js. The browser wiring (the IIFE, and
// the MAIN-world observer in linkedin-graphql.js) is skipped under node (no window), so only the
// module-scope helpers and the marker-based GraphQL parsers run here. The implementation is the source of
// truth. The LinkedIn source OBSERVES the page's own voyager GraphQL rather than scraping the DOM, so
// these fixtures are synthetic voyager-shaped JSON -- treated as INDICATIVE, not authoritative: a second
// fixture renames the wrapper keys to prove the parser keys on stable urn/shape MARKERS, not field paths.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  hash,
  mediaId,
  convIdFromHref,
  threadIdFromUrn,
  memberIdFromUrn,
  msToSeconds,
  toSnippet,
  firstLineOf,
  reactorsFrom,
  walk,
  memberNameMap,
  keyPaths,
  selfIdFromField,
  selfIdCommon,
  resolveSelfId,
  counterparts,
  parseConversations,
  parseMessages,
  conversationRow,
  placeNews,
  inboxIds,
  inboxConvIds,
  removalFloor,
  shouldSweep,
  messageRow,
  scrapeDiag,
  postUrl,
  shownText,
  LINKEDIN_ACCOUNT,
  parsePeople,
} = require("../../extension/chrome/linkedin-content.js");

// --- synthetic voyager fixtures -----------------------------------------------------------------------
// Self is "ACoAAself" (Owen Keller). CRUCIALLY, Scott is NOT discoverable as "the first tuple element
// of a conversation urn" (the old, broken heuristic): the only robust signal in these fixtures is that
// Scott is a PARTICIPANT in every conversation, while each counterpart appears in only one. These
// fixtures reproduce the two live /api/threads failures and prove the fix.
//
// A participant as LinkedIn sends it: the urn is on the participant, the name one level down with no urn.
function member(first, last, id) {
  return {
    hostIdentityUrn: "urn:li:fsd_profile:" + id,
    entityUrn: "urn:li:msg_messagingParticipant:urn:li:fsd_profile:" + id,
    participantType: {
      member: {
        firstName: { text: first },
        lastName: { text: last },
      },
      agent: null, custom: null, organization: null,
    },
  };
}

// A message node carrying ONLY the sender's urn (no name) -- the live shape. The name must come from the
// participant-derived nameMap, never the message itself.
function msg(body, at, senderId, convId) {
  return {
    entityUrn: "urn:li:msg_message:(urn:li:fsd_profile:" + senderId + "," + convId + ",1-" + at + ")",
    body: { text: body },
    deliveredAt: at,
    sender: { hostIdentityUrn: "urn:li:fsd_profile:" + senderId },
    conversation: { entityUrn: "urn:li:msg_conversation:(urn:li:fsd_profile:" + senderId + "," + convId + ")" },
  };
}

// THREE conversations, each including Scott (ACoAAself) with a DIFFERENT counterpart, so the common-
// participant heuristic can pick Scott as self with NO explicit viewer field:
//   1) a 1:1 with Ned Porter, latest message INCOMING (from Ned)   -- the first live failure
//   2) a 1:1 with Alice Ames, latest message OUTGOING (from Scott) -- the second live failure
//   3) a GROUP with Bob Roe + Carol Poe, latest incoming (from Bob)
const CONVOS = {
  data: {
    messengerConversationsBySyncToken: {
      elements: [
        {
          entityUrn: "urn:li:msg_conversation:(urn:li:fsd_profile:ACoAAned,2-ned==)",
          unreadCount: 2,
          groupChat: false,
          conversationParticipants: [member("Ned", "Porter", "ACoAAned"), member("Owen", "Keller", "ACoAAself")],
          messages: { elements: [msg("hi there", 1766966400000, "ACoAAned", "2-ned==")] },
        },
        {
          entityUrn: "urn:li:msg_conversation:(urn:li:fsd_profile:ACoAAself,2-alice==)",
          unreadCount: 0,
          groupChat: false,
          conversationParticipants: [member("Alice", "Ames", "ACoAAalice"), member("Owen", "Keller", "ACoAAself")],
          messages: { elements: [msg("on my way", 1766970000000, "ACoAAself", "2-alice==")] },
        },
        {
          entityUrn: "urn:li:msg_conversation:(urn:li:fsd_profile:ACoAAbob,2-grp==)",
          unreadCount: 1,
          groupChat: true,
          conversationParticipants: [
            member("Bob", "Roe", "ACoAAbob"),
            member("Carol", "Poe", "ACoAAcarol"),
            member("Owen", "Keller", "ACoAAself"),
          ],
          messages: { elements: [msg("team sync?", 1766973600000, "ACoAAbob", "2-grp==")] },
        },
      ],
    },
  },
};

// RENAMED-wrapper conversations payload (edges/node instead of elements). Proves the marker-based walk
// still finds the conversation nodes and the common heuristic still resolves self across them.
const CONVOS_RENAMED = {
  data: {
    messengerConversationsByCategory: {
      edges: CONVOS.data.messengerConversationsBySyncToken.elements.map((node) => ({ node })),
    },
  },
};

// Messages payload for the OPEN Ned conversation (2-ned==): Scott's own reply, then Ned's incoming line.
// Senders carry ONLY their urn -- the display name must come from the participant-derived nameMap.
const MSGS = {
  data: {
    messengerMessagesByConversation: {
      elements: [
        msg("my reply", 1766966460000, "ACoAAself", "2-ned=="),
        msg("hi there", 1766966400000, "ACoAAned", "2-ned=="),
      ],
    },
  },
};

// ---- hash (kept: the colon-free id contract) ---------------------------------------------------------

test("hash: stable, differs by input, short base36, NEVER contains a colon", () => {
  assert.equal(hash("hello"), hash("hello"));
  assert.notEqual(hash("hello"), hash("world"));
  assert.match(hash("hello"), /^[0-9a-z]+$/);
  for (const s of ["", "a", "::::", "a:b:c", "2-abc123==", "\x1f\x1f"]) {
    assert.ok(!hash(s).includes(":"), `hash(${JSON.stringify(s)}) contained a colon`);
  }
});

test("mediaId: stable, differs by message and index, 'P'-prefixed and NEVER contains a colon (a2850 S14)", () => {
  assert.equal(mediaId("M1:abc", 0), mediaId("M1:abc", 0)); // stable, so a re-walk re-derives the same id
  assert.notEqual(mediaId("M1:abc", 0), mediaId("M1:abc", 1)); // the index distinguishes two images on one message
  assert.notEqual(mediaId("M1:abc", 0), mediaId("M2:abc", 0)); // and the message id distinguishes two messages
  for (const id of ["M1:abc", "", "a:b:c", "2-x=="]) {
    assert.match(mediaId(id, 0), /^P[0-9a-z]+$/); // "P" prefix, colon-free: /api/media keys split at the first colon
  }
});

// ---- convIdFromHref (kept: the open-thread DOM signal) -----------------------------------------------

test("convIdFromHref: extracts <id> from a '/messaging/thread/<id>/' URL and stops at ?/#//", () => {
  assert.equal(convIdFromHref("https://www.linkedin.com/messaging/thread/2-abc123==/"), "2-abc123==");
  assert.equal(convIdFromHref("/messaging/thread/qq11?foo=1"), "qq11");
  assert.equal(convIdFromHref("/messaging/thread/qq11#frag"), "qq11");
  assert.equal(convIdFromHref("https://www.linkedin.com/feed/"), "");
  assert.equal(convIdFromHref(""), "");
  assert.equal(convIdFromHref(undefined), "");
});

// ---- threadIdFromUrn (kept) --------------------------------------------------------------------------

test("threadIdFromUrn: the fragment after the LAST ',' before ')', colon-free", () => {
  assert.equal(
    threadIdFromUrn("urn:li:msg_conversation:(urn:li:fsd_profile:ACoAAself,2-abc123==)"),
    "2-abc123=="
  );
  assert.ok(!threadIdFromUrn("urn:li:msg_conversation:(urn:li:fsd_profile:ACoAAself,2-abc123==)").includes(":"));
  assert.equal(convIdFromHref("/messaging/thread/2-abc123==/"), threadIdFromUrn("urn:li:msg_conversation:(urn:li:fsd_profile:ACoAAself,2-abc123==)"));
});

test("threadIdFromUrn: '' on junk (no tuple)", () => {
  assert.equal(threadIdFromUrn("garbage"), "");
  assert.equal(threadIdFromUrn("urn:li:msg_conversation:2-abc"), "");
  assert.equal(threadIdFromUrn(""), "");
  assert.equal(threadIdFromUrn(undefined), "");
});

// ---- memberIdFromUrn ---------------------------------------------------------------------------------

test("memberIdFromUrn: the bare id from a profile urn, and the first tuple element of a conv urn", () => {
  assert.equal(memberIdFromUrn("urn:li:fsd_profile:ACoAAned"), "ACoAAned");
  assert.equal(memberIdFromUrn("urn:li:fsd_profile:ACoAAself,2-abc123=="), "ACoAAself"); // stops at the comma
  assert.equal(memberIdFromUrn("not-a-urn"), "");
  assert.equal(memberIdFromUrn(undefined), "");
});

// ---- msToSeconds (kept) ------------------------------------------------------------------------------

test("msToSeconds: ms epoch -> integer seconds, null for a bad value", () => {
  assert.equal(msToSeconds(1766966400000), 1766966400);
  assert.ok(Number.isInteger(msToSeconds(1766966460500)));
  assert.equal(msToSeconds(0), null);
  assert.equal(msToSeconds(-5), null);
  assert.equal(msToSeconds("nope"), null);
  assert.equal(msToSeconds(null), null);
  assert.equal(msToSeconds(undefined), null);
});

// ---- content helpers (kept) --------------------------------------------------------------------------

test("firstLineOf / toSnippet: first non-blank line and a collapsed, capped snippet", () => {
  assert.equal(firstLineOf("\n\n  first \n second"), "first");
  assert.equal(firstLineOf(""), "");
  assert.equal(firstLineOf("x".repeat(500)).length, 200);
  assert.equal(toSnippet("  hi   there \n you "), "hi there you");
  assert.equal(toSnippet(""), "");
  assert.equal(toSnippet("y".repeat(500)).length, 200);
});

// ---- the marker-based walk (kept) --------------------------------------------------------------------

test("walk: visits every plain OBJECT node (not arrays), survives a throw, handles cycles", () => {
  const a = { x: 1, kids: [{ y: 2 }, { z: 3 }] };
  a.self = a; // a cycle
  const names = [];
  walk(a, (node) => {
    if (node.y === 2) throw new Error("one bad node must not abort the walk");
    names.push(Object.keys(node).join(","));
  });
  assert.ok(names.length >= 2);
});

// ---- member name map ---------------------------------------------------------------------------------

test("memberNameMap: maps each member id to its display name, first non-empty winning", () => {
  const map = memberNameMap(CONVOS);
  assert.equal(map.ACoAAned, "Ned Porter");
  assert.equal(map.ACoAAself, "Owen Keller");
  assert.equal(map.ACoAAalice, "Alice Ames");
  assert.equal(map.ACoAAbob, "Bob Roe");
  assert.equal(map.ACoAAcarol, "Carol Poe");
  // The bare-urn senders in a messages payload contribute no names on their own.
  assert.deepEqual(memberNameMap(MSGS), {});
});

// ---- self-id resolution ------------------------------------------------------------------------------

test("resolveSelfId: with NO explicit field, the common-participant heuristic picks Scott across 3 convos", () => {
  // Scott (ACoAAself) is the only member in all three conversations; each counterpart is in one.
  assert.equal(selfIdFromField(CONVOS), ""); // no viewer/mailbox field present
  assert.equal(selfIdCommon(CONVOS), "ACoAAself");
  assert.equal(resolveSelfId(CONVOS), "ACoAAself");
  // The renamed wrapper resolves identically -- the heuristic keys on urn markers, not field paths.
  assert.equal(resolveSelfId(CONVOS_RENAMED), "ACoAAself");
});

test("resolveSelfId: an explicit mailboxUrn (the field path) WINS over the common heuristic", () => {
  const payload = { data: { meta: { mailboxUrn: "urn:li:fsd_profile:ACoAAowner" }, c: CONVOS.data } };
  assert.equal(selfIdFromField(payload), "ACoAAowner"); // field path resolved it
  assert.equal(selfIdCommon(payload), "ACoAAself"); // common would say Scott
  assert.equal(resolveSelfId(payload), "ACoAAowner"); // field beats common
});

test("selfIdCommon: no clear winner (no repeated participant) returns '' rather than guess", () => {
  const single = {
    data: {
      x: {
        elements: [
          {
            entityUrn: "urn:li:msg_conversation:(urn:li:fsd_profile:ACoAAned,2-j==)",
            conversationParticipants: [member("Ned", "Porter", "ACoAAned"), member("Owen", "Keller", "ACoAAself")],
          },
        ],
      },
    },
  };
  // One conversation: both ids appear once -> a tie, no id reaches 2 -> no guess.
  assert.equal(selfIdCommon(single), "");
  assert.equal(resolveSelfId(single), "");
});

// ---- counterparts ------------------------------------------------------------------------------------

test("counterparts: the participants EXCEPT self, resolving bare-urn senders via the name map", () => {
  const conv = CONVOS.data.messengerConversationsBySyncToken.elements[0]; // Ned 1:1
  assert.deepEqual(counterparts(conv, "ACoAAself", memberNameMap(CONVOS)), ["Ned Porter"]);
  const grp = CONVOS.data.messengerConversationsBySyncToken.elements[2];
  assert.deepEqual(counterparts(grp, "ACoAAself", memberNameMap(CONVOS)), ["Bob Roe", "Carol Poe"]);
});

// ---- conversations parse -----------------------------------------------------------------------------

test("parseConversations: the Ned 1:1 excludes Scott -- counterparts, name, senderName, incoming", () => {
  const map = memberNameMap(CONVOS);
  const convs = parseConversations(CONVOS, "ACoAAself", map);
  const ned = convs.find((c) => c.id === "2-ned==");
  assert.deepEqual(ned.counterparts, ["Ned Porter"]); // Scott excluded
  assert.equal(ned.name, "Ned Porter"); // NOT "Ned Porter, Owen Keller"
  assert.equal(ned.group, false);
  assert.equal(ned.unread, true);
  assert.equal(ned.snippet, "hi there");
  assert.equal(ned.senderName, "Ned Porter"); // the real latest sender
  assert.equal(ned.outgoing, false);
});

test("parseConversations: a Scott-latest 1:1 is outgoing but still names the OTHER party", () => {
  const convs = parseConversations(CONVOS, "ACoAAself", memberNameMap(CONVOS));
  const alice = convs.find((c) => c.id === "2-alice==");
  assert.equal(alice.outgoing, true); // latest preview is Scott's
  assert.deepEqual(alice.counterparts, ["Alice Ames"]); // Scott excluded even when he is the sender
  assert.equal(alice.senderName, "Owen Keller");
});

test("parseConversations: the RENAMED wrapper still parses; a group has both others and is detected", () => {
  const convs = parseConversations(CONVOS_RENAMED, "ACoAAself", memberNameMap(CONVOS_RENAMED));
  const grp = convs.find((c) => c.id === "2-grp==");
  assert.equal(grp.group, true); // groupChat true (and >1 counterpart)
  assert.deepEqual(grp.counterparts, ["Bob Roe", "Carol Poe"]);
  assert.equal(grp.name, "Bob Roe, Carol Poe"); // both others, Scott excluded
});

// ---- conversation rows (the live /api/threads contract) ----------------------------------------------

test("conversationRow: INCOMING 1:1 -> from_name is the real sender, from_address '', to the counterpart", () => {
  const ned = parseConversations(CONVOS, "ACoAAself", memberNameMap(CONVOS)).find((c) => c.id === "2-ned==");
  const row = conversationRow(ned);
  assert.equal(row.source, "linkedin");
  assert.equal(row.source_thread_id, "2-ned==");
  assert.equal(row.chip, "DM");
  assert.equal(row.unread, true);
  assert.equal(row.from_name, "Ned Porter"); // the live bug was "Ned Porter, Owen Keller"
  assert.equal(row.from_address, "");
  assert.equal(row.to, "Ned Porter"); // counterparts, never "Owen Keller"
  assert.ok(!row.to.includes("Owen"));
  assert.ok(row.source_message_id.startsWith("L") && !row.source_message_id.includes(":"));
});

test("conversationRow: Scott-latest -> from_name 'me', from_address 'self', to the counterpart (not Scott)", () => {
  const alice = parseConversations(CONVOS, "ACoAAself", memberNameMap(CONVOS)).find((c) => c.id === "2-alice==");
  const row = conversationRow(alice);
  assert.equal(row.from_name, "me"); // the live bug showed "Owen Keller" as the other party
  assert.equal(row.from_address, "self");
  assert.equal(row.to, "Alice Ames");
  assert.ok(!row.to.includes("Owen"));
});

test("conversationRow: a GROUP -> chip 'Group DM', to-line joins both others (Scott excluded)", () => {
  const grp = parseConversations(CONVOS, "ACoAAself", memberNameMap(CONVOS)).find((c) => c.id === "2-grp==");
  const row = conversationRow(grp);
  assert.equal(row.chip, "Group DM");
  assert.equal(row.to, "Bob Roe, Carol Poe");
  assert.ok(!row.to.includes("Owen"));
});

test("conversationRow: a self-only conversation (no counterparts) sends to 'me'", () => {
  const row = conversationRow({ id: "c1", counterparts: [], name: "", snippet: "note", outgoing: true, ts: 1, unread: false, group: false });
  assert.equal(row.to, "me");
  assert.equal(row.from_name, "me");
});

test("parseConversations: a page and a nameless member are named, and only Scott's own chat is alone", () => {
  const owner = member("Owen", "Keller", "ACoAAself");
  const page = { hostIdentityUrn: "urn:li:fsd_company:9", participantType: { member: null, organization: { name: { text: "Acme" } } } };
  const nameless = { hostIdentityUrn: "urn:li:fsd_profile:ACoAAgone", participantType: { member: { distance: "OUT_OF_NETWORK" } } };
  const conv = (id, people) => ({ entityUrn: "urn:li:msg_conversation:(urn:li:fsd_profile:ACoAAself," + id + ")", conversationParticipants: people });
  const found = parseConversations([conv("2-a", [owner, page]), conv("2-b", [owner, nameless]), conv("2-c", [owner]), conv("2-d")], "ACoAAself", {});
  assert.deepEqual(found.map((c) => [c.name, c.alone]), [["Acme", false], ["LinkedIn Member", false], ["", true], ["", false]]);
});

test("conversationRow: returns null without an id", () => {
  assert.equal(conversationRow({ id: "", name: "A" }), null);
  assert.equal(conversationRow(null), null);
});

// ---- inbox truth (kept: L-row ids, open led first) ---------------------------------------------------

test("inboxIds: posts each conversation's L-row source_message_id (not the bare cid), open led first", () => {
  const recs = [
    { id: "2-aaa==", counterparts: ["Ned Porter"], name: "Ned Porter", snippet: "hi", ts: 1766966400, unread: true, group: false, outgoing: false, senderName: "Ned Porter" },
    { id: "2-bbb==", counterparts: ["Bob Roe"], name: "Bob Roe", snippet: "yo", ts: 1766966460, unread: false, group: false, outgoing: false, senderName: "Bob Roe" },
  ];
  const ids = inboxIds(recs, "2-bbb==");
  const idA = conversationRow(recs[0]).source_message_id;
  const idB = conversationRow(recs[1]).source_message_id;
  assert.deepEqual(ids, [idB, idA]);
  assert.ok(ids.every((x) => x.startsWith("L") && !x.includes(":")));
  assert.ok(!ids.includes("2-aaa==") && !ids.includes("2-bbb=="));
});

test("inboxIds: no open conversation keeps list order; empty records give an empty list", () => {
  const recs = [{ id: "2-aaa==", counterparts: ["A"], name: "A", snippet: "x", ts: 1, unread: false, group: false, outgoing: false }];
  assert.deepEqual(inboxIds(recs, ""), [conversationRow(recs[0]).source_message_id]);
  assert.deepEqual(inboxIds([], "2-x=="), []);
});

// ---- authoritative placement sweep (a2892): bare-cid seen-set, removal floor, gate -------------------

test("inboxConvIds: de-duped BARE conversation ids of the in-inbox convs (not L-row message ids)", () => {
  const recs = [
    { id: "2-aaa==", ts: 1766966400 },
    { id: "2-bbb==", ts: 1766966460 },
    { id: "2-aaa==", ts: 1766966400 }, // a duplicate conversation id collapses to one
  ];
  const ids = inboxConvIds(recs);
  assert.deepEqual(ids, ["2-aaa==", "2-bbb=="]);
  assert.ok(ids.every((x) => !x.startsWith("L") && !x.includes(":"))); // bare cids, the sweep's key shape
});

test("inboxConvIds: excludes ARCHIVE and SPAM, keeps a Sponsored InMail (a2883); empty gives an empty list", () => {
  const recs = [
    { id: "2-in==", ts: 10 },
    { id: "2-arch==", ts: 11, categories: ["ARCHIVE"] },
    { id: "2-spam==", ts: 12, categories: ["SPAM"] },
    { id: "2-ad==", ts: 13, type: "Sponsored" },
  ];
  assert.deepEqual(inboxConvIds(recs), ["2-in==", "2-ad=="]);
  assert.deepEqual(inboxConvIds([]), []);
  assert.deepEqual(inboxConvIds(null), []);
});

test("removalFloor: the oldest drawn in-inbox conv's ts, rounded up one second", () => {
  const recs = [
    { id: "2-new==", ts: 1766966460 },
    { id: "2-old==", ts: 1766966400 },
  ];
  assert.equal(removalFloor(recs), 1766966401); // oldest (1766966400) + 1
});

test("removalFloor: a STARRED conv contributes no floor (it may sit out of recency order, like a pin)", () => {
  const recs = [
    { id: "2-star==", ts: 1000, categories: ["STARRED"] }, // old star -> must NOT drag the floor down
    { id: "2-a==", ts: 1766966400 },
    { id: "2-b==", ts: 1766966460 },
  ];
  assert.equal(removalFloor(recs), 1766966401); // anchored on the oldest NON-starred conv
});

test("removalFloor: null when empty, all-starred, all-archived, or no parseable time", () => {
  assert.equal(removalFloor([]), null);
  assert.equal(removalFloor(null), null);
  assert.equal(removalFloor([{ id: "2-s==", ts: 5, categories: ["STARRED"] }]), null);
  assert.equal(removalFloor([{ id: "2-arch==", ts: 5, categories: ["ARCHIVE"] }]), null);
  assert.equal(removalFloor([{ id: "2-a==", ts: null }, { id: "2-b==", ts: undefined }]), null);
});

test("shouldSweep: a complete walk with any ids sweeps; a floored partial needs >= 10 convs; else no", () => {
  const ten = Array.from({ length: 10 }, (_, i) => "2-" + i);
  const nine = ten.slice(0, 9);
  assert.equal(shouldSweep(["2-a=="], true, null), true); // complete, any ids, floor irrelevant
  assert.equal(shouldSweep([], true, null), false); // complete but nothing seen
  assert.equal(shouldSweep(ten, false, 1766966401), true); // partial but floored and >= 10
  assert.equal(shouldSweep(nine, false, 1766966401), false); // floored but too few drawn
  assert.equal(shouldSweep(ten, false, null), false); // >= 10 but no floor -> unbounded, unsafe
});

// ---- messages parse ----------------------------------------------------------------------------------

test("parseMessages: body, ts, cid, senderName via the map, and self vs incoming via the self id", () => {
  const msgs = parseMessages(MSGS, "ACoAAself", memberNameMap(CONVOS));
  assert.equal(msgs.length, 2);

  const mine = msgs[0];
  assert.equal(mine.cid, "2-ned==");
  assert.equal(mine.body, "my reply");
  assert.equal(mine.senderId, "ACoAAself");
  assert.equal(mine.senderName, "Owen Keller");
  assert.equal(mine.outgoing, true);

  const hers = msgs[1];
  assert.equal(hers.senderId, "ACoAAned");
  assert.equal(hers.senderName, "Ned Porter"); // resolved from the participant-derived nameMap
  assert.equal(hers.outgoing, false);
});

test("parseMessages: with an UNKNOWN self id every message is treated as incoming", () => {
  const msgs = parseMessages(MSGS, "", memberNameMap(CONVOS));
  assert.ok(msgs.every((m) => m.outgoing === false));
});

test("messageRow: INCOMING carries the REAL sender's name (not the list); outgoing is self/me", () => {
  const map = memberNameMap(CONVOS);
  const msgs = parseMessages(MSGS, "ACoAAself", map);
  const cps = ["Ned Porter"]; // the Ned conversation's counterparts

  const mine = messageRow(msgs[0], cps, false);
  assert.equal(mine.source, "linkedin");
  assert.equal(mine.from_name, "me");
  assert.equal(mine.from_address, "self");
  assert.equal(mine.to, "Ned Porter");
  assert.ok(mine.source_message_id.startsWith("M") && !mine.source_message_id.includes(":"));

  const hers = messageRow(msgs[1], cps, false);
  assert.equal(hers.from_name, "Ned Porter"); // the actual sender via the map, NOT "Ned Porter, Owen Keller"
  assert.equal(hers.from_address, "");
  assert.equal(hers.to, "Ned Porter");
  assert.ok(!hers.from_name.includes("Owen"));
});

test("messageRow: null for an empty body or missing cid; id stable and distinct per message; group chip", () => {
  assert.equal(messageRow({ cid: "c1", body: "" }, ["Bob"], false), null);
  assert.equal(messageRow({ cid: "", body: "hi" }, ["Bob"], false), null);
  const a1 = messageRow({ cid: "c1", body: "hey", senderId: "s", ts: 10, senderName: "S" }, ["Bob"], false);
  const a2 = messageRow({ cid: "c1", body: "hey", senderId: "s", ts: 10, senderName: "S" }, ["Bob"], false);
  const b = messageRow({ cid: "c1", body: "hey", senderId: "s", ts: 20, senderName: "S" }, ["Bob"], false);
  assert.equal(a1.source_message_id, a2.source_message_id); // stable
  assert.notEqual(a1.source_message_id, b.source_message_id); // different ts -> different id
  // No counterparts -> to "me"; group flag -> "Group DM" chip.
  assert.equal(messageRow({ cid: "c1", body: "hey", senderId: "s", ts: 10 }, [], false).to, "me");
  assert.equal(messageRow({ cid: "c1", body: "hey", senderId: "s", ts: 10 }, ["Bob", "Carol"], true).chip, "Group DM");
});

// ---- the content-free diagnostic ---------------------------------------------------------------------

test("walk: a node its reader can't take is counted", () => {
  const before = walk.failures.TypeError || 0;
  walk({ a: { bad: true }, b: { bad: false } }, (node) => { if (node.bad) throw new TypeError("secret words"); });
  assert.equal(walk.failures.TypeError, before + 1);
  assert.deepEqual(Object.entries(scrapeDiag({ unreadable: { TypeError: 2 } })).filter(([k]) => /unreadable/.test(k)), [["unreadable_TypeError", 2]]);
});

test("parseMessages: reactions as LinkedIn lists them, whose they are, and silence told apart from none", () => {
  const of = (reactionSummaries) => parseMessages({ data: { m: { ...msg("hey", 1766966400000, "ACoAAned", "2-ned=="), reactionSummaries } } }, "ACoAAself", {})[0].reactions;
  assert.deepEqual(JSON.parse(of([{ emoji: "👍", count: 2, viewerReacted: true }, { emoji: "👏", count: 1, viewerReacted: false }, { emoji: "😮", count: 0 }])),
    [{ emoji: "👍", count: 2, mine: true }, { emoji: "👏", count: 1 }]);
  assert.equal(of([]), "");
  assert.equal(of(undefined), undefined);
});

test("reactorsFrom: reactor names out of a pill's accessible label, read-only, nobody invented (a2878)", () => {
  // "<emoji> <names>" and "<names> reacted with <emoji>" shapes, commas and a joining "and"/"&".
  assert.deepEqual(reactorsFrom("👍 Ann Lee, Bob Ng"), ["Ann Lee", "Bob Ng"]);
  assert.deepEqual(reactorsFrom("Ann Lee and Bob Ng reacted with 👍"), ["Ann Lee", "Bob Ng"]);
  assert.deepEqual(reactorsFrom("Ann Lee & Bob Ng"), ["Ann Lee", "Bob Ng"]);
  // A heart with its variation selector is stripped the same as a bare glyph.
  assert.deepEqual(reactorsFrom("❤️ Ann Lee"), ["Ann Lee"]);
  // A duplicate name is kept once, in order.
  assert.deepEqual(reactorsFrom("Ann Lee, Ann Lee, Bob Ng"), ["Ann Lee", "Bob Ng"]);
  // A bare count pill names nobody, and empty in is empty out.
  assert.deepEqual(reactorsFrom("👍 2"), []);
  assert.deepEqual(reactorsFrom(""), []);
});

test("postUrl: the post's own address from whatever names it, and nothing else", () => {
  const at = (what) => "https://www.linkedin.com/feed/update/urn:li:" + what + "/";
  assert.equal(postUrl("/feed/update/urn:li:activity:77/?utm=x"), at("activity:77"));
  assert.equal(postUrl("urn:li:fsd_update:(urn:li:ugcPost:88,MESSAGING_RESHARE,EMPTY,DEFAULT,false)"), at("ugcPost:88"));
  assert.equal(postUrl("https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A99"), at("share:99"));
  for (const none of ["", undefined, "https://evil.example/", "urn:li:fsd_profile:ACoAAself"]) assert.equal(postUrl(none), "");
});

test("shownText: only the shared post's own label is filled in, with what is known of it", () => {
  const post = { url: "", author: "", words: "" };
  assert.equal(shownText({ body: "[Shared post] is what he typed\n[Shared post]", post: { ...post, author: "Dee $& Dunn" } }),
    "[Shared post] is what he typed\n[Shared post by Dee $& Dunn]");
  assert.equal(shownText({ body: "[Shared post]", post: { ...post, words: "Hi" } }), "[Shared post: Hi]");
  assert.equal(shownText({ body: "[Shared post]", post }), "[Shared post]");
  assert.equal(shownText({ body: "[Shared post]", post: null }), "[Shared post]");
});

test("scrapeDiag: counts and flags only -- no name, text or urn anywhere", () => {
  assert.deepEqual(scrapeDiag({ conversations: 3, messages: 7, unread: 2, observed: { realtime: 4 }, sawSelfId: "ACoAAself", selfProven: true }), {
    type: "linkedin-scrape", conversations: 3, messages: 7, unread: 2, newerRows: 0, posts: 0, postsNamed: 0, parseFailures: 0, heard_realtime: 4,
    sawSelfId: true, selfProven: true,
  });
});

test("keyPaths: finds viewer/profile-urn locations by key name and value, content-free and collapsed", () => {
  const payload = {
    data: {
      viewerMailboxUrn: "urn:li:fsd_profile:ACoAASELF",
      conversations: [
        { participants: [{ profileUrn: "urn:li:fsd_profile:ACoAANed" }, { profileUrn: "urn:li:fsd_profile:ACoAASELF" }] },
        { participants: [{ profileUrn: "urn:li:fsd_profile:ACoAAKim" }] },
      ],
    },
  };
  const paths = keyPaths(payload, ["viewer", "mailbox"], true, 40);
  // The viewer field is caught by BOTH its name and its urn value; participant urns are caught by value.
  assert.equal(paths["data.viewerMailboxUrn"], true);
  // Array indices collapse to "[]" so the per-participant paths dedupe to ONE distinct schema location.
  assert.equal(paths["data.conversations[].participants[].profileUrn"], true);
  // Content-free: every key is a field path, never a value, and every value is the boolean true.
  for (const [p, flag] of Object.entries(paths)) {
    assert.equal(flag, true);
    assert.doesNotMatch(p, /ACoAA|urn:li:/, "paths carry field names only, never the urn value");
  }
  // The cap bounds the output.
  assert.ok(Object.keys(keyPaths(payload, ["profile", "participants", "conversations", "data", "urn"], true, 2)).length <= 2);
});

test("LINKEDIN_ACCOUNT is the single fixed 'linkedin' account", () => {
  assert.equal(LINKEDIN_ACCOUNT, "linkedin");
});

test("a conversation's place is told once, and again only when LinkedIn moves it", () => {
  const told = {};
  const at = (...categories) => [{ id: "2-a==", categories }];
  assert.deepEqual(placeNews(at("INBOX", "PRIMARY_INBOX"), told), { "2-a==": "inbox" });
  assert.deepEqual(placeNews(at("INBOX", "PRIMARY_INBOX"), told), {}, "an old list is not repeated");
  assert.deepEqual(placeNews(at("ARCHIVE"), told), { "2-a==": "away" });
  assert.deepEqual(placeNews(at(), told), {}, "no categories says nothing");
  assert.deepEqual(placeNews(at("INBOX"), told), { "2-a==": "inbox" });
});

test("parsePeople: each person once with their own id, groups and himself left out, only a 1st connection marked (a2869)", () => {
  const hit = (type, id, title, subtitle) => ({ type, targetEntityViewModel: { title: { text: title }, subtitle: subtitle && { text: subtitle }, entity: { "*profile": id && "urn:li:fsd_profile:" + id } } });
  const json = { data: { data: { found: { elements: [
    hit("GROUP_THREADS", "", "Dee, Bob, and Owen", "Group Message"), hit("CONNECTIONS", "ACoAdee", "Dee  Dunn • 1st", "Baker"),
    hit("PEOPLE", "ACoAdee", "Dee Dunn • 1st", "Baker"), hit("PEOPLE", "ACoAx", "Dee • Dunn • 3rd+"), hit("PEOPLE", "ACoAme", "Owen Keller"), hit("PEOPLE", "", "No Id • 1st")] } } } };
  assert.deepEqual(parsePeople(json, "ACoAme"), [
    { id: "ACoAdee", name: "Dee Dunn", headline: "Baker", connected: true }, { id: "ACoAx", name: "Dee • Dunn", headline: "", connected: false }]);
  assert.deepEqual(parsePeople({}, ""), []);
});
