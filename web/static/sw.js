/*
 * Bento service worker — makes the installed app open instantly and show the
 * last-loaded inbox shell offline.
 *
 * Caching strategy (the honest-freshness rule drives everything here):
 *  - /api/* is NEVER cached and NEVER served from cache. It is network-only, so
 *    the app can never show a stale API response as if it were fresh. Offline,
 *    an /api/* request simply fails and the UI falls back to its three honest
 *    freshness states ("No browser connected…", "Last synced unknown", etc.).
 *  - The static app shell (HTML, CSS, JS, PatternFly, fonts, icons, manifest)
 *    is precached on install and served cache-first, so the app paints offline.
 *  - Navigations are network-first with a cached-shell fallback, so an online
 *    launch gets the freshest index.html but an offline launch still opens.
 */
"use strict";

// The build id is substituted by the server (webserver/_extension.py) for the
// __BENTO_BUILD__ placeholder: it is a content hash of the shipped shell, so every
// deploy that changes the shell changes this name and the activate handler below drops
// the previous cache. A raw copy of this file (served without substitution) still works
// -- the literal placeholder is just a stable, if unversioned, cache name.
const CACHE_VERSION = "bento-shell-__BENTO_BUILD__";

// The app shell. Kept in sync by hand with index.html / app.css / the vendored
// PatternFly fonts. /api/* is deliberately absent — it must stay network-only.
//
// The versioned scripts/stylesheets carry the SAME ?v=__BENTO_BUILD__ the server stamps onto index.html,
// so what we precache here is exactly what index.html will request -- a new build changes every URL, the
// old cache's entries never match a new request, and a page can never run a MIX of old and new files
// (a2795). Fonts/icons/manifest stay unversioned: they're not the scope-sharing JS bundle, and the
// per-build cache name already drops them on activate. "?v=__BENTO_BUILD__" is substituted by the server.
const SHELL_ASSETS = [
  "/",
  "/static/index.html",
  "/static/app.css?v=__BENTO_BUILD__",
  "/static/keymap.js?v=__BENTO_BUILD__",
  "/static/idb.js?v=__BENTO_BUILD__",
  "/static/cache.js?v=__BENTO_BUILD__",
  "/static/app.js?v=__BENTO_BUILD__",
  "/static/app-state.js?v=__BENTO_BUILD__",
  "/static/app-helpers.js?v=__BENTO_BUILD__",
  "/static/app-opstate.js?v=__BENTO_BUILD__",
  "/static/app-actions.js?v=__BENTO_BUILD__",
  "/static/app-labels.js?v=__BENTO_BUILD__",
  "/static/app-leftpane.js?v=__BENTO_BUILD__",
  "/static/app-inbox.js?v=__BENTO_BUILD__",
  "/static/app-thread.js?v=__BENTO_BUILD__",
  "/static/app-compose.js?v=__BENTO_BUILD__",
  "/static/app-composer.js?v=__BENTO_BUILD__",
  "/static/app-texts.js?v=__BENTO_BUILD__",
  "/static/app-picker.js?v=__BENTO_BUILD__",
  "/static/app-settings.js?v=__BENTO_BUILD__",
  "/static/app-settings-detail.js?v=__BENTO_BUILD__",
  "/static/app-shell.js?v=__BENTO_BUILD__",
  "/static/patternfly.min.css?v=__BENTO_BUILD__",
  "/static/manifest.webmanifest",
  // Vendored fonts referenced by patternfly.min.css.
  "/static/assets/fonts/RedHatText/RedHatTextVF.woff2",
  "/static/assets/fonts/RedHatText/RedHatTextVF-Italic.woff2",
  "/static/assets/fonts/RedHatDisplay/RedHatDisplayVF.woff2",
  "/static/assets/fonts/RedHatDisplay/RedHatDisplayVF-Italic.woff2",
  "/static/assets/fonts/RedHatMono/RedHatMonoVF.woff2",
  "/static/assets/fonts/RedHatMono/RedHatMonoVF-Italic.woff2",
  "/static/assets/fonts/webfonts/fa-solid-900.woff2",
  "/static/assets/pficon/pf-v6-pficon.woff2",
  // App icons (provided by the integrator).
  "/static/assets/icons/icon-192.png",
  "/static/assets/icons/icon-512.png",
  "/static/assets/icons/icon-maskable-512.png",
];

// Precache every shell asset, tolerating any single asset that is missing (an
// icon the integrator has not dropped in yet must not break the whole install).
self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE_VERSION).then(function (cache) {
      return Promise.all(
        SHELL_ASSETS.map(function (url) {
          return cache
            .add(new Request(url, { cache: "reload" }))
            .catch(function (err) {
              console.warn("Bento SW: could not precache", url, err);
            });
        })
      );
    })
  );
  self.skipWaiting();
});

// Drop caches from older versions.
self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys
          .filter(function (key) { return key !== CACHE_VERSION; })
          .map(function (key) { return caches.delete(key); })
      );
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener("fetch", function (event) {
  const request = event.request;

  // Only ever intercept GETs; never cache POST /api/sync, /api/settings, etc.
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // Only handle our own origin. Leave cross-origin requests to the browser.
  if (url.origin !== self.location.origin) return;

  // CRITICAL: /api/* is network-only. Never serve it from cache, never cache it,
  // so a cached API response can never masquerade as fresh.
  if (url.pathname === "/api" || url.pathname.indexOf("/api/") === 0) {
    event.respondWith(fetch(request));
    return;
  }

  // App shell navigations: network-first, cached-shell fallback when offline.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(function (err) {
        console.warn("Bento SW: navigation offline, serving cached shell", err);
        return caches.match(request).then(function (cached) {
          return cached || caches.match("/") || caches.match("/static/index.html");
        });
      })
    );
    return;
  }

  // Everything else same-origin (static assets): cache-first, then network,
  // caching what we fetch.
  event.respondWith(
    caches.match(request).then(function (cached) {
      if (cached) return cached;
      return fetch(request).then(function (resp) {
        if (resp && resp.ok && resp.type === "basic") {
          const copy = resp.clone();
          caches.open(CACHE_VERSION).then(function (cache) {
            cache.put(request, copy);
          });
        }
        return resp;
      });
    })
  );
});
