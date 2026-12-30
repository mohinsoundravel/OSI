/*
 * Service worker for the home-screen app.
 *  - App files: network first (updates arrive immediately when online), cached copy offline.
 *  - Poller data (raw.githubusercontent.com): network first, last copy offline or on an HTTP error, so the
 *    dashboard opens with the last known state and its age instead of a blank globe.
 *  - Map tiles: cache first, capped, so revisited areas load instantly.
 * Nothing else is intercepted.
 */
const VERSION = 'osi-v9';
const SHELL = `${VERSION}-shell`;
const DATA = `${VERSION}-data`;
const TILES = `${VERSION}-tiles`;
const MAX_TILES = 600;

/* Every file the page loads from this site; scripts/check-syntax.mjs fails if one is missing. */
const SHELL_FILES = [
  './', 'index.html', 'manifest.webmanifest', 'icons/icon-192.png', 'poller/data/districts.json', 'poller/data/india-places.json',
  'poller/lib/news-core.mjs',
  'src/styles.css', 'src/main.js', 'src/sat-worker.js', 'src/pass-worker.js', 'src/app/sky.js', 'src/app/sky-plan.js',
  'src/app/app-state.js', 'src/app/boot.js', 'src/app/camera.js', 'src/app/core.js', 'src/app/demo.js',
  'src/app/fetchers.js', 'src/app/globe.js', 'src/app/hazards.js', 'src/app/icons.js', 'src/app/imagery-recovery.js', 'src/app/index.js', 'src/app/layers.js',
  'src/app/map-controls.js', 'src/app/place-info.js', 'src/app/points.js', 'src/app/rules.js',
  'src/app/satellites.js', 'src/app/scheduler.js', 'src/app/snapshots.js', 'src/app/spots.js',
  'src/app/state.js', 'src/app/tags.js', 'src/app/texture-loader.js', 'src/app/tiles.js',
  'src/app/ui/brief.js', 'src/app/ui/charts.js', 'src/app/ui/detail.js', 'src/app/ui/feed.js', 'src/app/ui/intro.js',
  'src/app/ui/panels.js', 'src/app/ui/rules-panel.js', 'src/app/ui/search.js', 'src/app/ui/sources.js',
  'src/app/ui/views.js', 'src/app/ui/zones-panel.js', 'src/app/weather.js',
  'src/vendor/three.min.js', 'src/vendor/satellite.min.js', 'src/vendor/topojson-client.min.js', 'src/vendor/countries-110m.json'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    /* Fetched past the HTTP cache too, so a new worker never installs with last deploy's files. */
    await cache.addAll(SHELL_FILES.map((f) => new Request(f, { cache: 'no-cache' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (!key.startsWith(VERSION)) await caches.delete(key);
    await self.clients.claim();
  })());
});

/* A copy served from the cache says so, so the page never shows old warnings as live. */
function savedCopy(hit) {
  if (hit.type === 'opaque') return hit;
  const headers = { ...Object.fromEntries(hit.headers), 'x-osi-saved-copy': '1' };
  return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers });
}

async function networkFirst(event, cacheName, timeoutMs) {
  const cache = await caches.open(cacheName);
  /* One entry per file: the dashboard's ?t= cache busters would otherwise pile up copies,
     and an offline match would return the oldest of them. */
  const url = new URL(event.request.url);
  const key = url.origin + url.pathname;
  /* The site's own files are always checked with the server (a 304 when unchanged), so a deploy
     shows on the next load instead of after the host's 10-minute cache. */
  const fetched = cacheName === SHELL ? fetch(event.request, { cache: 'no-cache' }) : fetch(event.request);
  /* Saved even when it arrives after the timeout, so a slow link still refreshes the copy. */
  event.waitUntil(fetched.then((res) => res.ok && cache.put(key, res.clone())).catch(() => {}));
  try {
    const res = await Promise.race([
      fetched,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs))
    ]);
    /* An HTTP error from the host (a 404, a rate limit, a 5xx) must not hide the copy saved last time. */
    if (!res.ok && res.type !== 'opaque') {
      const hit = await cache.match(key);
      if (hit) return savedCopy(hit);
    }
    return res;
  } catch (err) {
    const hit = await cache.match(key);
    if (hit) return savedCopy(hit);
    throw err;
  }
}

/* Only real images are kept: a sign-in page or an error saved here would be served for good. */
const isImage = (res) => res.ok && (res.headers.get('content-type') || '').startsWith('image/');

async function cacheFirst(request, cacheName, cap) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  if (hit && isImage(hit)) return hit;
  const res = await fetch(request);
  if (isImage(res)) {
    /* A full disk must not turn a tile that arrived into a failed one. */
    try {
      await cache.put(request, res.clone());
      if (cap && Math.random() < 0.05) {
        const keys = await cache.keys();
        for (const k of keys.slice(0, Math.max(0, keys.length - cap))) await cache.delete(k);
      }
    } catch { /* served uncached */ }
  }
  return res;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  /* no-store is the page asking for the network itself (the imagery probe). */
  if (req.method !== 'GET' || (req.cache === 'no-store' && new URL(req.url).hostname === 'server.arcgisonline.com')) return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) {
    event.respondWith(networkFirst(event, SHELL, 5000));
  } else if (url.hostname === 'raw.githubusercontent.com') {
    event.respondWith(networkFirst(event, DATA, 12000));
  } else if (url.hostname === 'server.arcgisonline.com' && url.pathname.includes('/tile/')) {
    event.respondWith(cacheFirst(req, TILES, MAX_TILES));
  }
});

/* Tapping a notification brings an open dashboard to the front, or opens it. */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || self.registration.scope;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = windows.find((w) => w.url.startsWith(self.registration.scope));
    if (open) return open.focus();
    return self.clients.openWindow(target);
  })());
});
