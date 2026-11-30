/* Arcana's service worker: keeps the deck close so the table opens fast.
 * - /api/ is never cached: the house is the only truth about a reading.
 * - art/ files are named by their source's hash, so they never change:
 *   cache-first, kept until the deck itself changes.
 * - the app shell and deck.json: network-first, cache as fallback, so an
 *   update shows on the next open and the table still opens offline.
 * Bump SHELL_VERSION when the app's own files change shape. (v2, 11/29: per-app cache names;
 * our table's old unscoped caches are cleared on its first activation. v3, 11/30, the Inspector's
 * catch: art is recognized by this table's own art/ folder (it was looking for /arcana/art/, so on
 * the public /tarot/ table the art landed in the shell cache and the prune never saw it), and a
 * room link's page is kept under its clean address, never one entry per invitation.)
 */
// Cache names carry this app's own path, so two tables on one origin (our table and a
// preview of the public one) never prune or replace each other's caches.
const SCOPE = new URL('./', self.location).pathname;
const SHELL_PREFIX = 'arcana-shell:' + SCOPE + ':';
const SHELL_VERSION = SHELL_PREFIX + 'v3';
const ART = 'arcana-art:' + SCOPE;
const ART_PATH = SCOPE + 'art/';
const SOUND_PATH = SCOPE + 'sound/';   // the table's sounds: hashed names like the art, kept with it
const FONTS = 'arcana-fonts';   // the same two Google fonts for any table: safe to share
const SHELL = ['./', 'index.html', 'app.css', 'app.js', 'seal.js', 'deck.json', 'manifest.webmanifest',
               'icon-180.png', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', (e) => {
    e.waitUntil(caches.open(SHELL_VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
    e.waitUntil(caches.keys().then((keys) => Promise.all(keys
        .filter((k) => (k.startsWith(SHELL_PREFIX) && k !== SHELL_VERSION) ||
                       k === 'arcana-shell-v1' || (k === 'arcana-art' && SCOPE.endsWith('/arcana/')))
        .map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
    const url = new URL(e.request.url);
    if (e.request.method !== 'GET') return;
    if (url.origin === self.location.origin && url.pathname.startsWith('/api/')) return;

    if (url.origin === self.location.origin && (url.pathname.startsWith(ART_PATH) || url.pathname.startsWith(SOUND_PATH))) {
        e.respondWith(caches.open(ART).then(async (c) => {
            const hit = await c.match(e.request);
            if (hit) return hit;
            const res = await fetch(e.request);
            if (res.ok) c.put(e.request, res.clone());
            return res;
        }));
        return;
    }
    if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
        e.respondWith(caches.open(FONTS).then(async (c) => {
            const hit = await c.match(e.request);
            const net = fetch(e.request).then((res) => { if (res.ok) c.put(e.request, res.clone()); return res; })
                .catch(() => hit);
            return hit || net;
        }));
        return;
    }
    if (url.origin === self.location.origin && url.pathname.startsWith(SCOPE)) {
        // a page opened from a link (?room=…&name=…) is the same page: keep it under its clean address
        const key = e.request.mode === 'navigate' ? url.origin + url.pathname : e.request;
        e.respondWith(fetch(e.request).then((res) => {
            if (res.ok) caches.open(SHELL_VERSION).then((c) => c.put(key, res.clone()));
            return res;
        }).catch(() => caches.match(key)));
    }
});

// When the deck changes (new art names), drop art no longer in deck.json.
self.addEventListener('message', (e) => {
    if (!e.data || e.data.type !== 'prune-art' || !Array.isArray(e.data.keep)) return;
    const keep = new Set(e.data.keep.map((p) => new URL(p, self.location).href));
    e.waitUntil(caches.open(ART).then(async (c) => {
        for (const req of await c.keys()) if (!keep.has(req.url)) await c.delete(req);
    }));
});
