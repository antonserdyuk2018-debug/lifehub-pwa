// Работа без интернета. Страница: сначала свежая из сети, без связи — сохранённая копия.
// Данные человека здесь не хранятся: они лежат в памяти браузера (localStorage).
const CACHE = 'lifehub-app-v3';
const FILES = ['./', './manifest.webmanifest', './icons/favicon-32.png', './icons/apple-touch-icon.png', './icons/icon-192.png', './icons/icon-512.png'];

self.addEventListener('install', e => {
    e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
    e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('lifehub') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
    const r = e.request;
    if (r.method !== 'GET' || new URL(r.url).origin !== location.origin) return;
    if (r.mode === 'navigate') {
        const net = fetch(r.url, { cache: 'no-cache' }).then(res => {
            if (res.ok) { const copy = res.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put('./', copy))); }
            return res;
        });
        // при очень медленной связи через 4 секунды открываем сохранённую копию
        const slow = new Promise(ok => setTimeout(ok, 4000)).then(() => caches.match('./')).then(c => c || net);
        e.respondWith(Promise.race([net, slow]).catch(() => caches.match('./').then(c => c || Response.error())));
        return;
    }
    e.respondWith(caches.match(r).then(c => c || fetch(r)));
});

// ===== Уведомления =====
// Сервер присылает только сигнал «пора», а текст берётся из памяти телефона (IndexedDB).
function idb(mode, fn) {
    return new Promise((ok, no) => {
        const o = indexedDB.open('lifehub-push', 1);
        o.onupgradeneeded = () => o.result.createObjectStore('kv');
        o.onerror = () => no(o.error);
        o.onsuccess = () => {
            const t = o.result.transaction('kv', mode), q = fn(t.objectStore('kv'));
            t.oncomplete = () => { o.result.close(); ok(q && q.result); };
            t.onerror = t.onabort = () => { o.result.close(); no(t.error); };
        };
    });
}
async function showDue() {
    const now = Date.now(); let due = [], shown = {};
    try { due = (await idb('readonly', s => s.get('due'))) || []; shown = (await idb('readonly', s => s.get('shown'))) || {}; } catch (e) { }
    const list = due.filter(x => x.t <= now + 60000 && x.t > now - 864e5 && !shown[x.id + '@' + x.t]);
    for (const x of list) shown[x.id + '@' + x.t] = now;
    for (const k in shown) if (now - shown[k] > 3 * 864e5) delete shown[k];
    try { await idb('readwrite', s => s.put(shown, 'shown')); } catch (e) { }
    const opt = { icon: './icons/icon-192.png', lang: 'ru', data: './' };
    // телефон требует показать хоть что-то на каждый сигнал
    if (!list.length) return self.registration.showNotification('Православный', { ...opt, body: 'Откройте приложение, чтобы посмотреть напоминания.', tag: 'lifehub' });
    return Promise.all(list.map(x => self.registration.showNotification(x.title, { ...opt, body: x.body, tag: x.id + '@' + x.t })));
}
self.addEventListener('push', e => e.waitUntil(showDue()));
self.addEventListener('notificationclick', e => {
    e.notification.close();
    e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(w => w.length ? w[0].focus() : self.clients.openWindow('./')));
});
