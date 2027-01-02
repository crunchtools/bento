"use strict";

// The observer in LinkedIn's own page (linkedin-graphql.js), over fetch and EventSource: what it hands on, and that
// the page gets its answers untouched. The XMLHttpRequest path is driven all through linkedin-page.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "../../extension/chrome/linkedin-graphql.js"), "utf8");
const API = "https://www.linkedin.com/voyager/api/";
const MESSAGES = API + "voyagerMessagingGraphQL/graphql?queryId=messengerMessages.1";
const REALTIME = "https://www.linkedin.com/realtime/connect?rc=1";
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/** LinkedIn's page with the observer in it; `answer` is what every fetch gives. */
function page(answer) {
  const heard = [];
  const asked = [];
  class EventSource {
    constructor(url) { this.url = url; this.on = []; EventSource.last = this; }
    addEventListener(type, fn) { if (type === "message") this.on.push(fn); }
  }
  class XMLHttpRequest { open() {} send() {} }
  const window = { location: { origin: "https://www.linkedin.com" }, XMLHttpRequest, EventSource, TextDecoder,
    postMessage: (data, origin) => heard.push([data.kind, data.body, origin]),
    fetch: (...args) => { asked.push(args); return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer); } };
  window.window = window;
  vm.runInContext(SOURCE, vm.createContext(window));
  return { window, heard, asked, EventSource };
}

test("fetch: a messaging answer is handed on, and the page still reads its own, whole", async () => {
  const answer = new Response('{"a":1}');
  const { window, heard, asked } = page(answer);
  const init = { headers: { x: "1" } };
  const got = await window.fetch(MESSAGES, init);
  await settle();
  assert.equal(got, answer);
  assert.equal(await got.text(), '{"a":1}');
  assert.deepEqual(heard, [["messages", '{"a":1}', "https://www.linkedin.com"]]);
  assert.equal(asked.length, 1, "no request of its own");
  assert.equal(asked[0][1], init);
});

test("fetch: other calls, refused ones and failures hand on nothing, and a failure still reaches the page", async () => {
  const other = page(new Response("{}"));
  await other.window.fetch(API + "feed/updates");
  const refused = page(new Response("{}", { status: 403 }));
  await refused.window.fetch(MESSAGES);
  const failed = page(new Error("offline"));
  await assert.rejects(failed.window.fetch(MESSAGES), /offline/);
  await settle();
  assert.deepEqual([other.heard, refused.heard, failed.heard], [[], [], []]);
});

test("fetch: the realtime stream is handed on line by line, without the heartbeats", async () => {
  const line = '{"urn":"urn:li:msg_message:1"}';
  const parts = ['data: {"heartbeat":1}\nda', "ta: " + line + "\n"];
  const stream = new ReadableStream({ start(c) { parts.forEach((p) => c.enqueue(new TextEncoder().encode(p))); c.close(); } });
  const { window, heard } = page(new Response(stream));
  const got = await window.fetch(REALTIME);
  await settle();
  assert.deepEqual(heard.map(([kind, body]) => [kind, body]), [["realtime", line]]);
  assert.equal(await got.text(), parts.join(""));
});

test("EventSource: messages on the realtime stream are handed on, and any other stream is left alone", () => {
  const { window, heard, EventSource } = page(new Response(""));
  const source = new window.EventSource(REALTIME);
  assert.ok(source instanceof EventSource);
  source.on.forEach((fn) => { fn({ data: '{"heartbeat":1}' }); fn({ data: '{"urn":"urn:li:msg_conversation:1"}' }); });
  assert.deepEqual(heard.map(([kind, body]) => [kind, body]), [["realtime", '{"urn":"urn:li:msg_conversation:1"}']]);
  assert.equal(new window.EventSource("https://www.linkedin.com/other").on.length, 0);
});

// A new build injected into an open LinkedIn tab (a2998) re-runs this script over the page that already has
// the orphaned copy. It must re-wrap the page's transport FROM THE PRISTINE ORIGINALS, not stack a second
// wrapper over the first -- a stacked wrapper would observe (and hand on) every response TWICE, doubling the
// load on Bento and risking duplicate rows. One fetch after two injections must still be observed exactly once.
test("re-injecting the observer does not stack: one fetch is still handed on once (a2998)", async () => {
  const heard = [];
  class EventSource { constructor(url) { this.url = url; this.on = []; } addEventListener(t, fn) { if (t === "message") this.on.push(fn); } }
  class XMLHttpRequest { open() {} send() {} }
  const answer = new Response('{"a":1}');
  const window = { location: { origin: "https://www.linkedin.com" }, XMLHttpRequest, EventSource, TextDecoder,
    postMessage: (data, origin) => heard.push([data.kind, data.body, origin]),
    fetch: () => Promise.resolve(answer) };
  window.window = window;
  const context = vm.createContext(window);
  vm.runInContext(SOURCE, context);
  vm.runInContext(SOURCE, context); // the new build, injected in place over the first, no tab reload
  await window.fetch(MESSAGES, { headers: {} });
  await settle();
  assert.equal(heard.length, 1, "a single fetch was observed once, not once per injected copy");
  assert.equal(heard[0][0], "messages");
});
