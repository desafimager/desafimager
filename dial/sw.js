// Speed Dial service worker
// - The page itself: shown straight from the device cache, then refreshed
//   in the background (a "Reload" toast appears when a new version arrives).
// - Tile icons that could not be stored inside the page (sites without CORS):
//   kept in a cache and served from it, so tiles draw without the network.
'use strict';
const PAGE = 'sd-page-v1';
const ICONS = 'sd-icons-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== PAGE && k !== ICONS) await caches.delete(k);
    await self.clients.claim();
  })());
});

const scopePath = new URL(self.registration.scope).pathname;
function isPage(req, url) {
  if (url.origin !== location.origin || !url.pathname.startsWith(scopePath)) return false;
  if (req.mode === 'navigate') return true;
  const rest = url.pathname.slice(scopePath.length);
  return rest === '' || rest === 'index.html';
}
const pageKey = url => new URL(scopePath, url).href;   // "…/dial/" and "…/dial/index.html" share one entry

async function notifyUpdated() {
  for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage({ type: 'updated' });
}

async function servePage(e, url) {
  const cache = await caches.open(PAGE);
  const key = pageKey(url);
  const cached = await cache.match(key);
  const fresh = fetch(e.request.url, { cache: 'no-cache', credentials: 'same-origin' }).then(async res => {
    if (!res || !res.ok || res.type !== 'basic') return res;
    const text = await res.clone().text();
    const old = cached ? await cached.clone().text() : null;
    await cache.put(key, res.clone());
    if (old !== null && old !== text) await notifyUpdated();
    return res;
  });
  if (cached) {
    e.waitUntil(fresh.catch(() => {}));
    return cached;
  }
  return fresh;
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (isPage(req, url)) { e.respondWith(servePage(e, url)); return; }
  // cached icon pictures (only those the page asked us to keep)
  if (req.destination === 'image' && req.mode === 'no-cors' && url.origin !== location.origin) {
    e.respondWith(caches.open(ICONS).then(c => c.match(req.url)).then(hit => hit || fetch(req)));
  }
});

// the page sends the full list of icon addresses it uses
self.addEventListener('message', e => {
  const d = e.data;
  if (!d || d.type !== 'icons' || !Array.isArray(d.urls)) return;
  e.waitUntil((async () => {
    const want = new Set(d.urls.filter(u => /^https?:/i.test(u)));
    const cache = await caches.open(ICONS);
    for (const r of await cache.keys()) if (!want.has(r.url)) await cache.delete(r);
    for (const u of want) {
      if (await cache.match(u)) continue;
      try {
        const res = await fetch(u, { mode: 'no-cors', credentials: 'omit', referrerPolicy: 'no-referrer' });
        if (res && (res.ok || res.type === 'opaque')) await cache.put(u, res);
      } catch (x) { /* offline: try again next time */ }
    }
  })());
});
