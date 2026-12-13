/* LifeHub — Service Worker: приложение открывается и без интернета.
   HTML: сначала сеть (всегда свежая версия), при отсутствии сети — копия из кэша.
   Остальное (иконки, фон, шрифты): из кэша, а в фоне обновляется. */
const CACHE = 'lifehub-v2';
const CORE = ['./', './index.html', './manifest.webmanifest',
  './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png', './icons/favicon-32.png'];
const OPTIONAL = ['./b.jpg']; // если файла нет рядом, это не ошибка

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(CORE);
    await Promise.all(OPTIONAL.map((u) => cache.add(u).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;
  if (!sameOrigin && !FONT_HOSTS.includes(url.hostname)) return;

  // Страница: сеть -> кэш
  if (req.mode === 'navigate' || (sameOrigin && url.pathname.endsWith('.html'))) {
    event.respondWith((async () => {
      try {
        // cache: 'no-cache' — всегда спрашиваем сервер, не берём устаревшую копию из HTTP-кэша браузера
        const fresh = await fetch(sameOrigin ? new Request(req.url, { cache: 'no-cache' }) : req);
        const cache = await caches.open(CACHE);
        cache.put(sameOrigin && req.mode === 'navigate' ? './index.html' : req, fresh.clone());
        return fresh;
      } catch (e) {
        return (await caches.match(req, { ignoreSearch: true })) || (await caches.match('./index.html')) || Response.error();
      }
    })());
    return;
  }

  // Остальное: кэш + фоновое обновление
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(req, { ignoreSearch: true });
    const network = fetch(req).then((res) => {
      if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
      return res;
    }).catch(() => null);
    return cached || (await network) || Response.error();
  })());
});
