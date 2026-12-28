/* ==========================================================================
   Timetable PWA — Offline-First Service Worker (Hardened v3)
   - Strict allowlist precache (zero unbounded dynamic cache growth)
   - Cache-first for static app shell + icons
   - Stale-While-Revalidate for schedule.json (instant offline + fresh updates)
   ========================================================================== */

const CACHE_VERSION = 'timetable-pwa-v16';

const PRECACHE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './schedule.json',
  './calendar.json',
  './styles/tokens.css',
  './styles/app.css',
  './js/theme-init.js',
  './js/store.js',
  './js/attendance.js',
  './js/ics-export.js',
  './js/time-engine.js',
  './js/icons.js',
  './js/app.js',
  './icons/apple-touch-icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/favicon.svg'
];

// Build strict normalized pathname allowlist scoped to this SW registration
const ALLOWED_PATHNAMES = new Set(
  PRECACHE_ASSETS.map((asset) => new URL(asset, self.registration.scope).pathname)
);
const SWR_DATA_PATHNAMES = new Map([
  [new URL('./schedule.json', self.registration.scope).pathname, './schedule.json'],
  [new URL('./calendar.json', self.registration.scope).pathname, './calendar.json']
]);

function isValidCacheableResponse(response) {
  return Boolean(response && response.status === 200 && response.type === 'basic');
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then((cache) => cache.addAll(PRECACHE_ASSETS))
      .then(() => self.skipWaiting())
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

  // Navigation requests: serve cached index.html immediately if offline
  if (request.mode === 'navigate') {
    event.respondWith(
      caches.match('./index.html', { ignoreSearch: true }).then((cached) => {
        const networkFetch = fetch(request)
          .then((response) => {
            if (isValidCacheableResponse(response)) {
              const copy = response.clone();
              caches.open(CACHE_VERSION).then((cache) => cache.put('./index.html', copy));
            }
            return response;
          })
          .catch(() => cached);

        return cached || networkFetch;
      })
    );
    return;
  }

  // Strictly ignore non-allowlisted paths so arbitrary URLs cannot bloat cache
  if (!ALLOWED_PATHNAMES.has(url.pathname)) return;

  // Stale-While-Revalidate for schedule.json & calendar.json
  const swrAsset = SWR_DATA_PATHNAMES.get(url.pathname);
  if (swrAsset) {
    event.respondWith(
      caches.open(CACHE_VERSION).then((cache) =>
        cache.match(swrAsset).then((cached) => {
          const networkPromise = fetch(request)
            .then((response) => {
              if (isValidCacheableResponse(response)) {
                cache.put(swrAsset, response.clone());
              }
              return response;
            })
            .catch(() => cached);

          return cached || networkPromise;
        })
      )
    );
    return;
  }

  // Cache-first for immutable static app shell assets & icons
  event.respondWith(
    caches.match(url.pathname).then((cached) => {
      if (cached) return cached;

      return fetch(request).then((response) => {
        if (isValidCacheableResponse(response)) {
          const copy = response.clone();
          caches.open(CACHE_VERSION).then((cache) => cache.put(url.pathname, copy));
        }
        return response;
      });
    })
  );
});
