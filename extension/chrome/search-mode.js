// search-mode.js — runs in the MAIN world of every site Bento reads, at document_start.
//
// Chrome draws nothing in a tab nobody is looking at, so a page that waits to be drawn waits for good: Messenger opens
// its search results in an animation frame, and LinkedIn loads older messages once the top of the list is seen (a2979).
// While Bento searches in such a tab, this runs those two for the page. At any other time, and in a tab that is being
// looked at, every call goes straight to Chrome. The page is never told it is visible or focused: sites mark messages
// read by that. The other half is searchMode and markSeen in common.js.
(function () {
  "use strict";
  if (window.__bentoSearchMode) return;
  window.__bentoSearchMode = true;

  var FRAME_MS = 16;
  var until = 0; // search mode ends by itself, should the script that began it be gone

  // --- animation frames: a timer stands in for the drawing. Its ids are negative, to tell them from Chrome's.
  var ask = window.requestAnimationFrame;
  var cancel = window.cancelAnimationFrame;
  window.requestAnimationFrame = function (draw) {
    if (!document.hidden || Date.now() >= until) return ask.apply(window, arguments);
    return -setTimeout(function () { draw(performance.now()); }, FRAME_MS);
  };
  window.cancelAnimationFrame = function (id) {
    if (id < 0) clearTimeout(-id);
    else cancel.apply(window, arguments);
  };

  // --- what the page watches for coming into view: element -> the observers on it. Nothing here keeps either alive.
  var watchers = new WeakMap();
  var callbacks = new WeakMap();
  window.IntersectionObserver = class IntersectionObserver extends window.IntersectionObserver {
    constructor(callback, options) {
      super(callback, options);
      callbacks.set(this, { tell: callback, on: new Set() });
    }
    observe(el) {
      super.observe(el);
      watchers.set(el, (watchers.get(el) || new Set()).add(this));
      callbacks.get(this).on.add(new WeakRef(el));
    }
    unobserve(el) {
      super.unobserve(el);
      if (watchers.has(el)) watchers.get(el).delete(this);
      // Drop el's weak ref (and any whose element is already gone), so ``on`` can't grow without bound as a
      // virtualized list observes and unobserves the same rows over a long-lived tab's life.
      callbacks.get(this).on.forEach((ref) => { const r = ref.deref(); if (!r || r === el) callbacks.get(this).on.delete(ref); });
    }
    disconnect() {
      super.disconnect();
      var mine = callbacks.get(this);
      mine.on.forEach((ref) => { var el = ref.deref(); if (el) watchers.get(el).delete(this); });
      mine.on.clear();
    }
  };

  // Tell whoever watches ``el`` that it is in view, as Chrome would.
  function see(el) {
    var box = el.getBoundingClientRect();
    (watchers.get(el) || []).forEach(function (observer) {
      callbacks.get(observer).tell.call(observer, [{ target: el, isIntersecting: true, intersectionRatio: 1,
        boundingClientRect: box, intersectionRect: box, rootBounds: null, time: performance.now() }], observer);
    });
  }

  window.addEventListener("message", function (e) {
    var said = e.source === window && e.data && e.data.bento === "bento-search-mode" ? e.data : null;
    if (!said) return;
    if (typeof said.ms === "number") until = Date.now() + said.ms;
    // Only what Bento names: others may load things, or mark them seen. In a tab Chrome calls visible too: one in a window
    // that is covered isn't drawn either (a2968).
    if (typeof said.seen === "string" && Date.now() < until) document.querySelectorAll(said.seen).forEach(see);
  });
})();
