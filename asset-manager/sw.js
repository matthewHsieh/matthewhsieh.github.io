const VERSION = 'am-2026-09-30';

const SHELL = 'shell-' + VERSION;

const CACHEABLE_HOSTS = new Set([ self.location.host, 'cdn.jsdelivr.net' ]);

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll([ './', './index.html' ])).catch(() => {}).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== SHELL).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (!CACHEABLE_HOSTS.has(url.host)) return;
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') return;
  const isNav = req.mode === 'navigate';
  const skipStore = isNav && url.search !== '';
  e.respondWith((async () => {
    try {
      const res = await fetch(isNav || url.host !== self.location.host ? req : new Request(req, {
        cache: 'no-cache'
      }));
      if (res && res.ok && !skipStore) {
        const copy = res.clone();
        caches.open(SHELL).then(c => c.put(req, copy)).catch(() => {});
      }
      return res;
    } catch (err) {
      const hit = await caches.match(req, isNav ? {
        ignoreSearch: true
      } : undefined);
      if (hit) return hit;
      if (isNav) {
        const home = await caches.match('./index.html');
        if (home) return home;
      }
      throw err;
    }
  })());
});
