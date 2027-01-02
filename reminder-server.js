// Сервер LifeHub для Cloudflare Workers: напоминания, общие списки и резервные копии.
// Напоминания: хранит только адрес устройства и время, тексты остаются на телефоне.
// Общие списки: записи приходят уже зашифрованными, ключ есть только в ссылке-приглашении, сервер его не видит.
// Резервные копии: тоже зашифрованы, открыть их можно только личным кодом, который хранится у человека.
// Голосовые команды: запись превращается в текст (Workers AI, подключение AI) и нигде не сохраняется.
// Нужно: база D1, подключённая под именем DB, и расписание (Cron) «* * * * *» — каждую минуту.

const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', '.push.apple.com', '.notify.windows.com', '.push.services.mozilla.com'];
const MAX_DEVICES = 200, MAX_TIMES = 500, PER_RUN = 40, LATE = 60 * 60 * 1000;
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json', ...CORS } });
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const text = s => new TextEncoder().encode(s);

const MAX_LISTS = 100, MAX_ITEMS = 500, DAY = 864e5;
let ready = false;
async function prepare(env) {
    if (ready) return;
    await env.DB.batch([
        env.DB.prepare('CREATE TABLE IF NOT EXISTS conf (k TEXT PRIMARY KEY, v TEXT NOT NULL)'),
        env.DB.prepare('CREATE TABLE IF NOT EXISTS devices (endpoint TEXT PRIMARY KEY, origin TEXT NOT NULL, times TEXT NOT NULL, next INTEGER)'),
        env.DB.prepare('CREATE INDEX IF NOT EXISTS devices_next ON devices (next)'),
        env.DB.prepare('CREATE TABLE IF NOT EXISTS lists (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, seen INTEGER NOT NULL)'),
        env.DB.prepare('CREATE TABLE IF NOT EXISTS items (list TEXT NOT NULL, id TEXT NOT NULL, u INTEGER NOT NULL, d INTEGER NOT NULL, x TEXT NOT NULL, v INTEGER NOT NULL, PRIMARY KEY (list, id))'),
        env.DB.prepare('CREATE INDEX IF NOT EXISTS items_v ON items (list, v)'),
        env.DB.prepare('CREATE TABLE IF NOT EXISTS backups (id TEXT NOT NULL, dev TEXT NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL, name TEXT NOT NULL, x TEXT NOT NULL, PRIMARY KEY (id, dev, day))')
    ]);
    ready = true;
}
// Ключи подписи создаются один раз и хранятся в базе
async function keys(env) {
    const read = () => env.DB.prepare("SELECT v FROM conf WHERE k = 'vapid'").first();
    let row = await read();
    if (!row) {
        const p = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
        const v = JSON.stringify({ pub: b64u(await crypto.subtle.exportKey('raw', p.publicKey)), jwk: await crypto.subtle.exportKey('jwk', p.privateKey) });
        await env.DB.prepare("INSERT OR IGNORE INTO conf (k, v) VALUES ('vapid', ?)").bind(v).run();
        row = await read();
    }
    return JSON.parse(row.v);
}
function goodEndpoint(s, env) {
    try {
        const u = new URL(s);
        if (env.TEST_PUSH_HOST && u.host === env.TEST_PUSH_HOST) return true; // только для проверки на своём компьютере
        return s.length < 1000 && u.protocol === 'https:' && !u.port && PUSH_HOSTS.some(h => h[0] === '.' ? u.hostname.endsWith(h) : u.hostname === h);
    } catch (e) { return false; }
}
// Уведомление без содержимого: телефон сам достаёт текст из своей памяти
async function push(endpoint, origin, k, signKey) {
    const head = b64u(text(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    const body = b64u(text(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: origin })));
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signKey, text(head + '.' + body));
    const res = await fetch(endpoint, { method: 'POST', headers: { TTL: '86400', Urgency: 'high', Authorization: `vapid t=${head}.${body}.${b64u(sig)}, k=${k.pub}` } });
    await res.body?.cancel();
    return res.status;
}
const signer = k => crypto.subtle.importKey('jwk', k.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);

// Обмен общим списком: принять изменения устройства и вернуть всё, что изменилось после номера since
async function syncList(b, env) {
    const now = Date.now(), id = String(b.list || ''), since = Math.max(0, Math.floor(Number(b.since)) || 0);
    if (!/^[\w-]{22}$/.test(id)) return json({ error: 'bad list' }, 400);
    let l = await env.DB.prepare('SELECT seq, seen FROM lists WHERE id = ?').bind(id).first();
    if (!l) {
        if (!b.create) return json({ error: 'no list' }, 404);
        if ((await env.DB.prepare('SELECT COUNT(*) AS n FROM lists').first()).n >= MAX_LISTS) return json({ error: 'full' }, 403);
        await env.DB.prepare('INSERT OR IGNORE INTO lists (id, seq, seen) VALUES (?, 0, ?)').bind(id, now).run();
        l = { seq: 0, seen: now };
    }
    const items = (Array.isArray(b.items) ? b.items : []).slice(0, 30).filter(i => i && /^[\w.-]{1,40}$/.test(i.id) && Number.isSafeInteger(i.u) && typeof i.x === 'string' && i.x.length <= 4000);
    if (items.length) {
        const n = (await env.DB.prepare('SELECT COUNT(*) AS n FROM items WHERE list = ? AND d = 0').bind(id).first()).n;
        if (n + items.filter(i => !i.d).length > MAX_ITEMS + 30) return json({ error: 'full' }, 403);
        await env.DB.batch([
            env.DB.prepare('UPDATE lists SET seq = seq + 1, seen = ? WHERE id = ?').bind(now, id),
            // побеждает более позднее изменение; время «из будущего» ограничиваем
            ...items.map(i => env.DB.prepare('INSERT INTO items (list, id, u, d, x, v) VALUES (?1, ?2, ?3, ?4, ?5, (SELECT seq FROM lists WHERE id = ?1)) ON CONFLICT (list, id) DO UPDATE SET u = excluded.u, d = excluded.d, x = excluded.x, v = excluded.v WHERE excluded.u > items.u')
                .bind(id, i.id, Math.min(i.u, now + 5 * 60000), i.d ? 1 : 0, i.x))
        ]);
    } else if (now - l.seen > DAY) await env.DB.prepare('UPDATE lists SET seen = ? WHERE id = ?').bind(now, id).run();
    const { results } = await env.DB.prepare('SELECT id, u, d, x, v FROM items WHERE list = ? AND v > ? ORDER BY v').bind(id, since).all();
    return json({ seq: results.length ? results[results.length - 1].v : since, items: results.map(r => ({ id: r.id, u: r.u, d: r.d, x: r.x })) });
}

// Резервные копии: по одной на день, последние 7 дней для каждого устройства
const MAX_BACKUPS = 50, MAX_DEV = 5, KEEP = 7, MAX_COPY = 1800000;
async function backups(path, b, env) {
    const id = String(b.id || ''), dev = String(b.dev || ''), day = String(b.day || '');
    if (!/^[\w-]{22}$/.test(id)) return json({ error: 'bad id' }, 400);
    if (path === '/backup/list') {
        const { results } = await env.DB.prepare('SELECT dev, day, at, name, LENGTH(x) AS size FROM backups WHERE id = ? ORDER BY at DESC').bind(id).all();
        return json({ copies: results });
    }
    if (path === '/backup/off') { await env.DB.prepare('DELETE FROM backups WHERE id = ?').bind(id).run(); return json({ ok: true }); }
    if (!/^[\w-]{4,24}$/.test(dev) || !/^(\d{4}-\d\d-\d\d|before)$/.test(day)) return json({ error: 'bad copy' }, 400);
    if (path === '/backup/get') {
        const r = await env.DB.prepare('SELECT x FROM backups WHERE id = ? AND dev = ? AND day = ?').bind(id, dev, day).first();
        return r ? json({ x: r.x }) : json({ error: 'no copy' }, 404);
    }
    if (path === '/backup/save') {
        if (typeof b.x !== 'string' || !b.x || b.x.length > MAX_COPY) return json({ error: 'too big' }, 413);
        const have = (await env.DB.prepare('SELECT dev FROM backups WHERE id = ? GROUP BY dev').bind(id).all()).results;
        if (!have.length && (await env.DB.prepare('SELECT COUNT(DISTINCT id) AS n FROM backups').first()).n >= MAX_BACKUPS) return json({ error: 'full' }, 403);
        if (have.length >= MAX_DEV && !have.some(r => r.dev === dev)) // шестое устройство вытесняет самое давнее
            await env.DB.prepare('DELETE FROM backups WHERE id = ?1 AND dev = (SELECT dev FROM backups WHERE id = ?1 GROUP BY dev ORDER BY MAX(at) LIMIT 1)').bind(id).run();
        await env.DB.batch([
            env.DB.prepare('INSERT INTO backups (id, dev, day, at, name, x) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT (id, dev, day) DO UPDATE SET at = ?4, name = ?5, x = ?6').bind(id, dev, day, Date.now(), String(b.name || '').slice(0, 20), b.x),
            env.DB.prepare("DELETE FROM backups WHERE id = ?1 AND dev = ?2 AND day <> 'before' AND day NOT IN (SELECT day FROM backups WHERE id = ?1 AND dev = ?2 AND day <> 'before' ORDER BY day DESC LIMIT ?3)").bind(id, dev, KEEP)
        ]);
        return json({ ok: true });
    }
    return json({ error: 'not found' }, 404);
}

// Речь в текст: короткая запись WAV → слова. Запись не хранится, считаем только число запросов за день
const MAX_VOICE = 420000, VOICE_DAY = 1000;
const HINT = 'Команды: открой календарь, псалом 50, Матфея глава 5, вечерние молитвы, девятый час, покаянный канон, акафист Николаю, купить хлеб и молоко, запиши, напомни завтра в 10 позвонить маме, пауза, быстрее, назад, домой.';
async function voice(req, env) {
    if (!env.AI) return json({ error: 'no ai' }, 501);
    if (Number(req.headers.get('Content-Length')) > MAX_VOICE) return json({ error: 'too big' }, 413);
    const a = new Uint8Array(await req.arrayBuffer());
    if (a.length > MAX_VOICE) return json({ error: 'too big' }, 413);
    if (a.length < 1000 || String.fromCharCode(...a.subarray(0, 4)) !== 'RIFF') return json({ error: 'bad audio' }, 400);
    const day = new Date().toISOString().slice(0, 10);
    await env.DB.prepare("INSERT INTO conf (k, v) VALUES ('voice', ?1) ON CONFLICT (k) DO UPDATE SET v = CASE WHEN substr(v, 1, 10) = ?2 THEN ?2 || ' ' || (CAST(substr(v, 12) AS INTEGER) + 1) ELSE ?1 END").bind(day + ' 1', day).run();
    const n = Number((await env.DB.prepare("SELECT v FROM conf WHERE k = 'voice'").first()).v.slice(11));
    if (n > VOICE_DAY) return json({ error: 'limit' }, 429);
    let bin = ''; for (let i = 0; i < a.length; i += 8192) bin += String.fromCharCode.apply(null, a.subarray(i, i + 8192));
    let r;
    try { r = await env.AI.run('@cf/openai/whisper-large-v3-turbo', { audio: btoa(bin), language: 'ru', task: 'transcribe', initial_prompt: HINT, condition_on_previous_text: false }); }
    catch (e) { console.log('voice', String(e && e.message || e)); return json({ error: 'ai', message: String(e && e.message || e).slice(0, 200) }, 502); }
    let t = String(r && r.text || '').replace(/\s+/g, ' ').trim();
    if (/субтитр|продолжение следует|спасибо за просмотр|dimatorzok|подписывайтесь/i.test(t) || t.length > 300) t = ''; // на тишине модель иногда выдумывает такие фразы
    return json({ text: t });
}

export default {
    async fetch(req, env) {
        if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
        const path = new URL(req.url).pathname;
        try {
            if (!env.DB) return json({ error: 'База D1 не подключена. Имя подключения должно быть DB.' }, 500);
            if (req.method === 'GET' && path === '/') { await prepare(env); await keys(env); return json({ ok: true, app: 'LifeHub', message: 'Сервер напоминаний, общих списков и резервных копий работает', version: 4, voice: !!env.AI }); }
            if (req.method === 'GET' && path === '/key') { await prepare(env); return json({ key: (await keys(env)).pub }); }
            if (req.method !== 'POST') return json({ error: 'not found' }, 404);
            if (path === '/voice') { await prepare(env); return await voice(req, env); }
            const raw = await req.text();
            if (raw.length > (path === '/backup/save' ? MAX_COPY + 1000 : 150000)) return json({ error: 'too big' }, 413);
            const b = JSON.parse(raw);
            await prepare(env);
            if (path === '/list') return await syncList(b, env);
            if (path.startsWith('/backup/')) return await backups(path, b, env);
            if (!goodEndpoint(String(b.endpoint || ''), env)) return json({ error: 'bad endpoint' }, 400);
            if (path === '/sync') {
                const now = Date.now(), origin = new URL(String(b.origin)).origin;
                if (!/^https:/.test(origin) && !env.TEST_PUSH_HOST) return json({ error: 'bad origin' }, 400);
                const times = [...new Set((Array.isArray(b.times) ? b.times : []).map(Number).filter(t => Number.isFinite(t) && t > now - 60000 && t < now + 400 * 864e5).map(Math.floor))].sort((x, y) => x - y).slice(0, MAX_TIMES);
                const known = await env.DB.prepare('SELECT 1 FROM devices WHERE endpoint = ?').bind(b.endpoint).first();
                if (!known && (await env.DB.prepare('SELECT COUNT(*) AS n FROM devices').first()).n >= MAX_DEVICES) return json({ error: 'full' }, 403);
                await env.DB.prepare('INSERT INTO devices (endpoint, origin, times, next) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (endpoint) DO UPDATE SET origin = ?2, times = ?3, next = ?4')
                    .bind(b.endpoint, origin, JSON.stringify(times), times[0] ?? null).run();
                return json({ ok: true, count: times.length });
            }
            if (path === '/off') { await env.DB.prepare('DELETE FROM devices WHERE endpoint = ?').bind(b.endpoint).run(); return json({ ok: true }); }
            if (path === '/test') { // только для уже подключённого устройства
                const d = await env.DB.prepare('SELECT endpoint, origin FROM devices WHERE endpoint = ?').bind(b.endpoint).first();
                if (!d) return json({ error: 'unknown device' }, 404);
                const k = await keys(env), status = await push(d.endpoint, d.origin, k, await signer(k));
                return json({ ok: status >= 200 && status < 300, status });
            }
            return json({ error: 'not found' }, 404);
        } catch (e) { return json({ error: String(e && e.message || e) }, 500); }
    },
    async scheduled(event, env) {
        await prepare(env);
        const now = Date.now();
        if (new Date(now).getUTCHours() === 2 && new Date(now).getUTCMinutes() === 17) await env.DB.batch([ // раз в сутки убираем старое
            env.DB.prepare('DELETE FROM items WHERE d = 1 AND u < ?').bind(now - 90 * DAY),
            env.DB.prepare('DELETE FROM items WHERE list IN (SELECT id FROM lists WHERE seen < ?)').bind(now - 365 * DAY),
            env.DB.prepare('DELETE FROM lists WHERE seen < ?').bind(now - 365 * DAY)
        ]);
        const { results } = await env.DB.prepare('SELECT * FROM devices WHERE next <= ? ORDER BY next LIMIT ?').bind(now + 5000, PER_RUN).all();
        if (!results.length) return;
        const k = await keys(env), key = await signer(k);
        const jobs = await Promise.all(results.map(async d => {
            let status = 0;
            try { status = await push(d.endpoint, d.origin, k, key); } catch (e) { }
            if (status === 404 || status === 410) return env.DB.prepare('DELETE FROM devices WHERE endpoint = ?').bind(d.endpoint);
            const ok = status >= 200 && status < 300;
            if (!ok) console.log('push', new URL(d.endpoint).host, status);
            if (!ok && now - d.next < LATE) return null; // сбой: повторим через минуту, но не дольше часа
            const left = JSON.parse(d.times).filter(t => t > now + 5000);
            // «AND next» — чтобы не затереть список, который телефон прислал в эту же секунду
            return env.DB.prepare('UPDATE devices SET times = ?, next = ? WHERE endpoint = ? AND next = ?').bind(JSON.stringify(left), left[0] ?? null, d.endpoint, d.next);
        }));
        const done = jobs.filter(Boolean);
        if (done.length) await env.DB.batch(done);
    }
};
