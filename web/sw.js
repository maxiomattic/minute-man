// Minute Man service worker (web build only; the phone app updates through Capgo instead).
// The build fills in the version and the app-shell URL list (CACHE and SHELL below).
// - App shell (index.html with inlined CSS/JS, manifest, icons): cache-first, so the app opens instantly offline.
// - A new deploy ships a new sw.js; the browser installs it in the background, it precaches the new shell,
//   takes over at once (skipWaiting + clients.claim) and drops old caches. It never reloads an open page:
//   the page keeps running what it loaded, and the next open gets the new version from the cache.
// - /api/*, version.json and ota/* bypass the worker entirely (network only, never cached here).
const CACHE = 'mm-__VERSION__';
const SHELL = __SHELL__;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // cache: 'reload' skips the HTTP cache so the new shell really is the new build.
    await Promise.all(SHELL.map(async (url) => {
      const res = await fetch(new Request(url, { cache: 'reload' }));
      if (!res.ok) throw new Error(`${url}: ${res.status}`);
      await cache.put(url, res);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== CACHE && key.startsWith('mm-')) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const p = url.pathname;
  if (p.startsWith('/api/') || p === '/version.json' || p.startsWith('/ota/') || p === '/sw.js') return;

  // Any page navigation is the single-page app: serve the cached shell, fall back to the network.
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      return (await cache.match('/')) || fetch(req).catch(async () => (await caches.match('/')) || Response.error());
    })());
    return;
  }
  // Other same-origin files (icons, manifest): cache-first, cached on first use.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    const res = await fetch(req);
    if (res.ok && res.type === 'basic') cache.put(req, res.clone()).catch(() => {});
    return res;
  })());
});
