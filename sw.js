/* ==========================================================================
   Timetable PWA — Offline-First Service Worker (Hardened v4)
   - Strict allowlist precache (zero duplicate fetches, zero unbounded growth)
   - Atomic version updates: waits cleanly for user Refresh on updates
   - Cache-first for static app shell + icons scoped to CACHE_VERSION
   - Stale-While-Revalidate for schedule.json & calendar.json
   - Guaranteed non-null Response fallbacks when offline
   ========================================================================== */

const CACHE_VERSION = 'timetable-pwa-v31';

const PRECACHE_ASSETS = [
  './index.html',
  './manifest.json',
  './schedule.json',
  './calendar.json',
  './friends.json',
  './styles/tokens.css',
  './styles/app.css',
  './js/theme-init.js',
  './js/store.js',
  './js/attendance.js',
  './js/firebase-sync.js',
  './js/ics-export.js',
  './js/time-engine.js',
  './js/icons.js',
  './js/app.js',
  './icons/apple-touch-icon-n-180.png',
  './icons/icon-n-192.png',
  './icons/icon-n-512.png',
  './icons/favicon-n.svg',
  './icons/paper-grain.svg'
];

const SCOPE_PATHNAME = new URL('./', self.registration.scope).pathname;

// Map normalized pathnames -> canonical precache asset key
const PATHNAME_TO_ASSET = new Map(
  PRECACHE_ASSETS.map((asset) => [new URL(asset, self.registration.scope).pathname, asset])
);
PATHNAME_TO_ASSET.set(SCOPE_PATHNAME, './index.html');

const SWR_DATA_PATHNAMES = new Map([
  [new URL('./schedule.json', self.registration.scope).pathname, './schedule.json'],
  [new URL('./calendar.json', self.registration.scope).pathname, './calendar.json'],
  [new URL('./friends.json', self.registration.scope).pathname, './friends.json']
]);

function isValidCacheableResponse(response) {
  return Boolean(response && response.status === 200 && response.type === 'basic');
}

function offlineFallbackResponse(isJson) {
  if (isJson) {
    return new Response('{"error":"offline"}', {
      status: 503,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }
  return new Response(
    '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline · Timetable</title></head><body style="font-family:system-ui,sans-serif;padding:24px;text-align:center"><h1>Offline</h1><p>Reconnect to load the latest timetable.</p></body></html>',
    {
      status: 503,
      headers: { 'Content-Type': 'text/html; charset=utf-8' }
    }
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then((cache) =>
        Promise.all(
          PRECACHE_ASSETS.map((asset) =>
            cache.add(new Request(asset, { cache: 'reload' }))
          )
        )
      )
      .then(() => {
        // Activate immediately only on first-ever install; on updates wait for user Refresh
        if (!self.registration.active) {
          return self.skipWaiting();
        }
        return undefined;
      })
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_VERSION)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Navigation requests: network-first with version-scoped offline fallback
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(new Request(request.url, { cache: 'no-cache' }))
        .then((response) => {
          if (isValidCacheableResponse(response)) {
            const copy = response.clone();
            event.waitUntil(
              caches.open(CACHE_VERSION).then((cache) => cache.put('./index.html', copy))
            );
          }
          return response;
        })
        .catch(() =>
          caches
            .open(CACHE_VERSION)
            .then((cache) => cache.match('./index.html'))
            .then((cached) => cached || offlineFallbackResponse(false))
        )
    );
    return;
  }

  // Strictly ignore non-allowlisted paths so arbitrary URLs cannot bloat cache
  const canonicalAsset = PATHNAME_TO_ASSET.get(url.pathname);
  if (!canonicalAsset) return;

  // Stale-While-Revalidate for schedule.json & calendar.json
  const swrAsset = SWR_DATA_PATHNAMES.get(url.pathname);
  if (swrAsset) {
    const networkPromise = fetch(request)
      .then((response) => {
        if (isValidCacheableResponse(response)) {
          const copy = response.clone();
          event.waitUntil(
            caches.open(CACHE_VERSION).then((cache) => cache.put(swrAsset, copy))
          );
        }
        return response;
      })
      .catch(() => null);

    event.waitUntil(networkPromise);
    event.respondWith(
      caches
        .open(CACHE_VERSION)
        .then((cache) => cache.match(swrAsset))
        .then((cached) => {
          if (cached) return cached;
          return networkPromise.then((res) => res || offlineFallbackResponse(true));
        })
    );
    return;
  }

  // Cache-first for static app shell assets & icons, strictly scoped to CACHE_VERSION
  event.respondWith(
    caches.open(CACHE_VERSION).then((cache) =>
      cache.match(canonicalAsset).then((cached) => {
        if (cached) return cached;

        return fetch(request)
          .then((response) => {
            if (isValidCacheableResponse(response)) {
              const copy = response.clone();
              event.waitUntil(cache.put(canonicalAsset, copy));
            }
            return response;
          })
          .catch(() => offlineFallbackResponse(false));
      })
    )
  );
});
