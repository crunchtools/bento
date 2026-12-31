// linkedin-graphql.js — runs in the MAIN world of every LinkedIn messaging tab, at document_start.
//
// LinkedIn's messaging DOM has no stable thread ids, no machine-readable timestamps, and a virtualised,
// sparse conversation pane, so scraping it cannot work. The page drives everything off its own voyager
// GraphQL. This script OBSERVES those responses -- the ones the page already makes for itself -- and
// bridges each to the isolated-world content script over window.postMessage, exactly as gmail-sync.js
// bridges Gmail's own sync requests.
//
// It is strictly READ-ONLY and OBSERVATIONAL. It adds ZERO requests: it never opens, modifies, retries
// or replays a request, and never touches a response the page receives. It never reads or sends any
// cookie, token, header or credential. It reads only:
//   - the response TEXT of the messaging queries it recognises;
//   - the page's realtime stream, and of that only the events that name a message or a conversation: that is
//     how a message reaches a conversation nobody has open, and how a read on the phone gets here;
//   - the answer to the page's own "create message" call: proof that a message was really posted;
//   - the address and BODY of the page's own "change this conversation" calls, once LinkedIn has accepted them: which
//     conversation was marked read, archived, moved back or deleted;
//   - the answer to the page's own people search on its New message form, when Bento typed a name there for Scott.
// It posts that text to the isolated world. Message text and participant names are never logged. Everything
// is wrapped so it can never throw into the page.
(function () {
  "use strict";
  if (window.__bentoLinkedinGraphql) return;
  window.__bentoLinkedinGraphql = true;

  // Only voyager MESSAGING GraphQL responses are of interest; every other voyager call is ignored.
  var GQL_PATH = "voyagerMessagingGraphQL/graphql";

  // Classify a messaging URL. The GraphQL queries go by the queryId query-param present AT RUNTIME (never a hard-coded
  // hash -- the hash churns, the operation name in queryId does not). Returns "conversations" |
  // "messages" | "mailboxCounts" | "realtime" | "created" | "marked" | "people", or "" for any other call (ignored).
  function kindFor(url) {
    var u = String(url || "");
    if (/\/realtime\/connect\b/.test(u)) return "realtime";
    if (/[Mm]essagingDashMessengerMessages\b.*[?&]action=createMessage\b/.test(u)) return "created";
    if (/[Mm]essagingDashMessengerConversations\b/.test(u)) return "marked";
    if (/[?&]queryId=voyagerMessagingDashMessagingTypeahead\b/.test(u)) return "people";
    if (u.indexOf(GQL_PATH) < 0) return "";
    if (u.indexOf("messengerConversations") >= 0) return "conversations";
    if (u.indexOf("messengerMessages") >= 0) return "messages";
    if (u.indexOf("messengerMailboxCounts") >= 0) return "mailboxCounts";
    return "";
  }

  // Bridge one observed response body to the isolated world. Best-effort; swallows every error so a
  // messaging or serialisation failure never disturbs the page.
  function emit(kind, body) {
    try {
      if (!kind || typeof body !== "string" || !body) return;
      window.postMessage({ bento: "bento-li-gql", kind: kind, body: body }, window.location.origin);
    } catch (e) {
      void e;
    }
  }

  // The answer to one people search, with the name that was searched for: answers can come out of order.
  function emitPeople(url, body) {
    var asked = /[(,]keyword:([^,)]*)/.exec(String(url).split("variables=")[1] || "");
    emit("people", JSON.stringify({ keyword: asked ? decodeURIComponent(asked[1]) : "", answer: body }));
  }

  // One accepted change to a conversation. LinkedIn's answer to most is empty, so what was asked is handed on instead.
  function emitChange(method, url, body) {
    if (/^get$/i.test(method || "GET")) return;
    emit("marked", JSON.stringify({ url: url, body: typeof body === "string" ? body : "" }));
  }

  // The realtime stream is lines of "data: {json}" that never end. Hand on each complete line that names a
  // message or a conversation; heartbeats, typing and presence are dropped here. Returns the unfinished tail.
  function emitLines(chunk) {
    var lines = chunk.split("\n");
    var tail = lines.pop();
    lines.forEach(function (line) {
      if (/^data:/.test(line) && /msg_message|msg_conversation/.test(line)) emit("realtime", line.slice(5).trim());
    });
    return tail;
  }

  // --- fetch: observe the body on a CLONE so the page's own handling is never consumed or altered ----
  var origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function (input, init) {
      // Call through first and hand the page back the ORIGINAL promise, untouched, always.
      var promise = origFetch.apply(this, arguments);
      try {
        var url = input && typeof input === "object" && input.url ? input.url : String(input || "");
        var kind = kindFor(url);
        if (kind) {
          // A detached branch off a resolved copy: read a CLONE's text so the page's own stream is never
          // consumed, and never block or reject the promise the page is awaiting.
          promise.then(
            function (res) {
              try {
                if (kind === "marked") {
                  if (res.ok) emitChange((init && init.method) || input.method, url, init && init.body);
                  return;
                }
                if (!res.ok) return;
                if (kind === "realtime") {
                  var reader = res.clone().body.getReader();
                  var decoder = new TextDecoder();
                  var tail = "";
                  (function next() {
                    reader.read().then(function (part) {
                      if (part.done) return;
                      tail = emitLines(tail + decoder.decode(part.value, { stream: true }));
                      next();
                    }, function () {}); // the page closed the stream; it opens a new one itself
                  })();
                  return;
                }
                res.clone().text().then(function (txt) {
                  if (kind === "people") emitPeople(url, txt);
                  else emit(kind, txt);
                }, function () {});
              } catch (e) {
                void e;
              }
            },
            function () {}
          );
        }
      } catch (e) {
        void e;
      }
      return promise;
    };
  }

  // --- XHR: observe responseText in a load handler; the request itself is never changed ---------------
  var origOpen = XMLHttpRequest.prototype.open;
  var origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      this.__bentoLiKind = kindFor(String(url || ""));
      this.__bentoLiCall = [method, String(url || "")];
    } catch (e) {
      this.__bentoLiKind = "";
    }
    return origOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function (body) {
    try {
      if (this.__bentoLiKind) {
        var xhr = this;
        var kind = this.__bentoLiKind;
        if (kind === "realtime") {
          var read = 0;
          var tail = "";
          xhr.addEventListener("progress", function () {
            try {
              var all = xhr.responseText || "";
              tail = emitLines(tail + all.slice(read));
              read = all.length;
            } catch (e) {
              void e;
            }
          });
        }
        xhr.addEventListener("load", function () {
          try {
            if (kind === "realtime" || xhr.status < 200 || xhr.status > 299) return;
            if (kind === "marked") emitChange(xhr.__bentoLiCall[0], xhr.__bentoLiCall[1], body);
            // The page asks for this one as a blob, which has no responseText.
            else if (kind === "people" && xhr.responseType === "blob") {
              xhr.response.text().then(function (txt) { emitPeople(xhr.__bentoLiCall[1], txt); }, function () {});
            } else if (kind === "people") emitPeople(xhr.__bentoLiCall[1], xhr.responseText || "");
            else emit(kind, xhr.responseText || "");
          } catch (e) {
            void e;
          }
        });
      }
    } catch (e) {
      void e;
    }
    return origSend.apply(this, arguments);
  };

  // --- EventSource: the third way a page can hold a realtime stream open --------------------------------
  var OrigEventSource = window.EventSource;
  if (typeof OrigEventSource === "function") {
    window.EventSource = new Proxy(OrigEventSource, {
      construct: function (target, args) {
        var source = new target(args[0], args[1]);
        try {
          if (kindFor(args[0]) === "realtime") {
            source.addEventListener("message", function (e) { emitLines("data:" + e.data + "\n"); });
          }
        } catch (e) {
          void e;
        }
        return source;
      }
    });
  }
})();
