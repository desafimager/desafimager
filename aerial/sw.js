// Aerial service worker
// - The app files (page, aerial.js, manifest) are kept on the device: Aerial opens without the network
//   and opens fast. Each start also fetches them fresh in the background; when something changed, the page
//   is told and shows "Aerial was updated · Reload".
// - Nothing else is touched: feeds, covers and audio go to the network as usual. Audio (and video) do not
//   even pass by this worker: browsers that can be told so (Chromium 123+) send them straight to the network.
//   A live radio stream never ends, and Edge on Android was seen to wait forever on one routed past here.
'use strict';
const CACHE = 'aerial-app-v1';
const FILES = ['./', 'aerial.js', 'manifest.json'];

const scopePath = new URL(self.registration.scope).pathname;
const keyFor = (url) => {
  const rest = url.pathname.slice(scopePath.length);
  return new URL(rest === '' || rest === 'index.html' ? scopePath : url.pathname, url).href; // ".../aerial/" and ".../aerial/index.html" share one entry
};

self.addEventListener('install', (e) => {
  if (e.addRoutes) { // each on its own, so that a rule an older browser does not know cannot undo the other
    for (const dest of ['audio', 'video']) {
      try { e.waitUntil(e.addRoutes([{ condition: { requestDestination: dest }, source: 'network' }]).catch(() => {})); } catch (x) { /* not supported */ }
    }
  }
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'no-cache' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

function isAppFile(req, url) {
  if (url.origin !== location.origin || !url.pathname.startsWith(scopePath)) return false;
  if (req.mode === 'navigate') return true;
  const rest = url.pathname.slice(scopePath.length);
  return rest === '' || rest === 'index.html' || rest === 'aerial.js' || rest === 'manifest.json';
}

let notifyTimer = null;
function notifyUpdated() { // the page and aerial.js often change together: one note
  clearTimeout(notifyTimer);
  notifyTimer = setTimeout(async () => {
    for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage({ type: 'updated' });
  }, 500);
}

// Fetches one app file fresh and stores it; says "updated" when it differs from the stored copy.
// Requests for the same file at the same time share one download.
const inFlight = new Map();
function refreshFile(cache, key) {
  if (!inFlight.has(key)) {
    inFlight.set(key, (async () => {
      const cached = await cache.match(key);
      const res = await fetch(key, { cache: 'no-cache', credentials: 'same-origin' });
      if (!res || !res.ok || res.type !== 'basic') return res;
      const text = await res.clone().text();
      const old = cached ? await cached.text() : null;
      await cache.put(key, res.clone());
      if (old !== null && old !== text) notifyUpdated();
      return res;
    })().finally(() => inFlight.delete(key)));
  }
  return inFlight.get(key).then((res) => res && res.clone());
}

async function serve(e, url) {
  const cache = await caches.open(CACHE);
  const key = keyFor(url);
  const cached = await cache.match(key);
  const fresh = refreshFile(cache, key);
  // Opening the page also checks the other app files: the browser may run aerial.js from its own memory
  // without asking this worker, and an update would then go unnoticed.
  if (e.request.mode === 'navigate') {
    const others = FILES.map((f) => new URL(f, self.registration.scope).href).filter((k) => k !== key);
    e.waitUntil(Promise.all(others.map((k) => refreshFile(cache, k).catch(() => {}))));
  }
  if (cached) {
    e.waitUntil(fresh.catch(() => {}));
    return cached;
  }
  return fresh;
}

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (isAppFile(e.request, url)) e.respondWith(serve(e, url));
});
