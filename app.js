/* Arcana — the reading table (take two, 2026-11-29).
 *
 * Two houses, one table. Nobody draws: the house shuffles all 78 with
 * cryptographic randomness, seals the deal with SHA-256 before anyone sees it,
 * and only ever reveals cards as they're turned.
 *  - remote (the makers' own table): a small home server keeps one shared
 *    table (/api/arcana), so two people on different devices turn the cards
 *    together and see each other's turns within seconds. ?who=miru seats the fox.
 *  - local (the public Cow & Fox Tarot): the house lives in the visitor's own
 *    browser (crypto.getRandomValues + localStorage). Nothing leaves the device.
 *    A companion (a friend, or the person's own AI with browser control) can
 *    sit at the same table from another tab of the same browser:
 *    ?seat=companion, or the "turning as" switch in the margin.
 *  - a room (public table, when <meta name="arcana-rooms"> names a room host):
 *    the table moves into a room found by a short code, so people on any device,
 *    and their AIs, read together. The room is the dealer, like the home server;
 *    each browser still checks the seal itself and keeps its own copy at the end.
 * The page picks its house from <meta name="arcana-house" content="local">.
 */
(function () {
    'use strict';

    const MODE = ((document.querySelector('meta[name="arcana-house"]') || {}).content || 'remote').trim();
    const LOCAL = MODE === 'local';
    const API = '/api/arcana';
    const TEXT = '︎';  // ask for the text (not emoji) form of a symbol
    const $ = (id) => document.getElementById(id);
    const esc = (v) => { const d = document.createElement('div'); d.textContent = v == null ? '' : String(v); return d.innerHTML; };
    const escA = (v) => esc(v).replace(/"/g, '&quot;').replace(/'/g, '&#39;');   // inside attribute quotes
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const KEY = LOCAL ? 'tarot.' : 'arcana.';   // the two tables never share a browser's notes

    let D = null;                 // deck.json
    const prefs = { spread: LOCAL ? 'three' : 'us', reversals: true, companion: '' };
    try { Object.assign(prefs, JSON.parse(localStorage.getItem(KEY + 'prefs') || '{}')); } catch (e) { /* private mode */ }
    delete prefs.shareQuestion;   // was one switch for every room; since 11/30 each room starts private
    function savePrefs() { try { localStorage.setItem(KEY + 'prefs', JSON.stringify(prefs)); } catch (e) { /* fine */ } }

    // Seats. The home table: the cow and the fox. The public table: you, and
    // optionally a companion whose turns come from their own tab (seat kept per tab).
    const params = new URLSearchParams(location.search);
    let WHO;
    if (!LOCAL) WHO = params.get('who') === 'miru' ? 'miru' : 'mu';
    else {
        let seat = params.get('seat') === 'companion' ? 'companion' : null;
        try { seat = seat || sessionStorage.getItem('tarot.seat'); } catch (e) { /* fine */ }
        WHO = seat === 'companion' ? 'companion' : 'you';
        try { sessionStorage.setItem('tarot.seat', WHO); } catch (e) { /* fine */ }
    }
    function setSeat(seat) { WHO = seat; try { sessionStorage.setItem('tarot.seat', seat); } catch (e) { /* fine */ } }
    function seatName(who) {
        if (!LOCAL) return { mu: 'the cow', miru: 'the fox' }[who] || who;
        if (who === 'companion') return prefs.companion || 'your companion';
        if (who === 'you') return WHO === 'companion' ? 'the reader' : 'you';
        return who;   // someone in a room, by the name they gave
    }
    const NAME = new Proxy({}, { get: (_, who) => seatName(who) });

    // Rooms: only the public table, only when the page names a room host.
    // While building, a page on localhost can point at a local one: ?rooms=http://localhost:8787
    const ROOMS = (() => {
        if (!LOCAL) return '';
        let base = ((document.querySelector('meta[name="arcana-rooms"]') || {}).content || '').trim();
        const dev = params.get('rooms');
        if (dev && /^(localhost|127\.0\.0\.1)$/.test(location.hostname)) base = dev;
        return base.replace(/\/+$/, '');
    })();
    let room = null;      // { code, display, name, key, state, ws, up, at, retry }
    let prevWho = null;   // the seat to return to on leaving a room

    let mode = 'setup';
    let question = '';
    let shown = null;             // the reading on the table (public view from the house)
    let following = true;         // follow the newest reading (false while looking at an old one)
    // a reading set aside with "new reading" (finished or not) stays aside, even after the app
    // is closed and reopened on this device; it still waits in past readings
    let dismissed = null;
    try { dismissed = localStorage.getItem(KEY + 'setAside'); } catch (e) { /* private mode */ }
    function setAside(id) { dismissed = id; try { localStorage.setItem(KEY + 'setAside', id || ''); } catch (e) { /* fine */ } }
    let busy = false;
    let geo = null;
    let closeAt = -1;
    let note = '';

    // said when the room service itself doesn't answer: never a guessed cause (12/07, the safety follow-through)
    const ROOM_DOWN = 'the room service isn’t answering right now. Your own table still works';
    function roomDown() { const e = new Error(ROOM_DOWN); e.down = true; return e; }
    async function roomFetch(url, opts) {
        let r;
        try { r = await fetch(url, opts); } catch (e) { throw roomDown(); }
        const j = await r.json().catch(() => null);
        return { r, j: j || {}, ours: !!j };
    }
    function err(msg) {
        const e = $('err'); e.textContent = msg; e.classList.add('on');
        clearTimeout(err.t); err.t = setTimeout(() => e.classList.remove('on'), 5000);
    }

    /* ------------------------------------------------------------ the houses */
    const RemoteHouse = (() => {
        async function api(path, body) {
            const r = await fetch(API + path, body
                ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
                : { cache: 'no-store' });
            const j = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(j.error || ('the house said ' + r.status));
            return j;
        }
        return {
            deal: (b) => api('/deal', b),
            turn: (b) => api('/turn', b),
            current: () => api('/current'),
            readings: () => api('/readings'),
            reading: (id) => api('/reading/' + encodeURIComponent(id)),
        };
    })();

    // The same promises as the server, kept in this browser: a full shuffle of 78
    // from crypto.getRandomValues (rejection-sampled, so no card is favoured), a
    // coin per card for reversal, a random salt, and a SHA-256 seal over the deal.
    // Only turned cards leave this object; the deal itself waits in localStorage.
    const LocalHouse = (() => {
        const STORE = 'tarot.readings.v1', MAX = 300;
        const load = () => { try { return JSON.parse(localStorage.getItem(STORE) || '[]'); } catch (e) { return []; } };
        const save = (rs) => {
            try { localStorage.setItem(STORE, JSON.stringify(rs.slice(-MAX))); }
            catch (e) { throw new Error('this browser won’t keep readings (private mode?)'); }
        };
        function rnd(n) {
            const lim = Math.floor(0x100000000 / n) * n, a = new Uint32Array(1);
            do { crypto.getRandomValues(a); } while (a[0] >= lim);
            return a[0] % n;
        }
        const pad = (v, n) => String(v).padStart(n || 2, '0');
        const stamp = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
        function pub(r) {
            const positions = r.positions.map((label, i) => {
                const t = r.turns[i];
                const p = { label, turned: !!t };
                if (t) Object.assign(p, { card: r.cards[i][0], reversed: r.cards[i][1], turnedBy: t.by, turnedAt: t.at });
                return p;
            });
            const out = { id: r.id, createdAt: r.createdAt, spread: r.spread, question: r.question, reversals: r.reversals,
                          dealtBy: r.dealtBy, seal: r.seal, positions, complete: r.turns.every(Boolean) };
            if (r.held) out.held = true;
            if (r.pin) out.pin = r.pin;
            if (out.complete) out.disclosure = { cards: r.disclosed || r.cards, salt: r.salt };
            return out;
        }
        return {
            async deal(b) {
                const order = Array.from({ length: 78 }, (_, i) => i);
                for (let i = 77; i > 0; i--) { const j = rnd(i + 1); [order[i], order[j]] = [order[j], order[i]]; }
                const cards = b.positions.map((_, i) => [order[i], !!(b.reversals && rnd(2) === 1)]);
                const now = new Date();
                const id = stamp(now).replace(/[-:]/g, '').replace('T', '-') + '-' + pad(now.getMilliseconds(), 3) + pad(rnd(1000), 3);
                const salt = Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, '0')).join('');
                const r = { id, createdAt: stamp(now), spread: b.spread, question: b.question || '', reversals: !!b.reversals,
                            dealtBy: b.by, positions: b.positions, cards, salt,
                            seal: window.ArcanaSeal.sealOf(id, cards, salt), turns: b.positions.map(() => null) };
                const rs = load(); rs.push(r); save(rs);
                return { reading: pub(r) };
            },
            async turn(b) {
                const rs = load(), r = rs.find((x) => x.id === b.id);
                if (!r) throw new Error('no such reading');
                if (!(b.position >= 0 && b.position < r.positions.length)) throw new Error('bad position');
                if (!r.turns[b.position]) { r.turns[b.position] = { by: b.by, at: stamp(new Date()) }; save(rs); }
                return { reading: pub(r) };
            },
            async current() { const rs = load(); return { reading: rs.length ? pub(rs[rs.length - 1]) : null }; },
            async readings() {
                return { readings: load().slice().reverse().slice(0, 60).map((r) => ({ id: r.id, createdAt: r.createdAt,
                    spread: r.spread, question: r.question, cards: r.positions.length, turned: r.turns.filter(Boolean).length })) };
            },
            async reading(id) { const r = load().find((x) => x.id === id); if (!r) throw new Error('no such reading'); return { reading: pub(r) }; },
            async clear() { try { localStorage.removeItem(STORE); localStorage.removeItem(KEY + 'setAside'); } catch (e) { /* fine */ } },
            // a finished reading from a room: this browser keeps its own copy (the room forgets)
            // Returns true once this browser holds the copy. The cards kept are the ones shown on the mat,
            // and the disclosure is kept beside them, so a mismatch (or a changed seal) still shows on reopening.
            keep(v, me) {
                if (!v || !v.complete || !v.disclosure) return false;
                const rs = load();
                if (rs.some((x) => x.id === v.id)) return true;
                const who = (n) => (n === me ? 'you' : n);
                const shownCards = v.positions.map((p) => [p.card, !!p.reversed]);
                const rec = { id: v.id, createdAt: v.createdAt, spread: v.spread, question: v.question || '', reversals: !!v.reversals,
                              dealtBy: who(v.dealtBy), positions: v.positions.map((p) => p.label), cards: shownCards,
                              salt: v.disclosure.salt, seal: v.seal, turns: v.positions.map((p) => ({ by: who(p.turnedBy), at: p.turnedAt })) };
                if (JSON.stringify(shownCards) !== JSON.stringify(v.disclosure.cards)) rec.disclosed = v.disclosure.cards;
                if (v.held) rec.held = true;
                if (v.pin) rec.pin = v.pin;
                rs.push(rec);
                try { save(rs); return true; } catch (e) { return false; }   // private mode: nothing kept, so not marked kept
            },
        };
    })();

    // A room's house: the room deals and keeps the table; this browser follows it live.
    const RoomHouse = (() => {
        const kept = new Set();
        // the seal this browser first saw for each room reading, and whether the cards were still face down then
        let pins = {};
        try { pins = JSON.parse(localStorage.getItem('tarot.roomSeals') || '{}'); } catch (e) { /* fine */ }
        function pin(v) {
            if (!pins[v.id]) {
                pins[v.id] = { seal: v.seal, sealed: !v.complete };
                const ids = Object.keys(pins);
                while (ids.length > 200) delete pins[ids.shift()];
                try { localStorage.setItem('tarot.roomSeals', JSON.stringify(pins)); } catch (e) { /* this tab still remembers */ }
            }
            return pins[v.id];
        }
        let mineQ = {};   // the reader's own question, when it isn't shared, rides along on their screen only
        try { mineQ = JSON.parse(sessionStorage.getItem('tarot.roomQuestions') || '{}'); } catch (e) { /* fine */ }
        async function api(path, b) {
            const h = { 'Content-Type': 'application/json' };
            if (room.key) h['X-Reader-Key'] = room.key;
            const { r, j, ours } = await roomFetch(`${ROOMS}/api/rooms/${room.code}${path}`, { method: 'POST', headers: h, body: JSON.stringify(b || {}) });
            if (r.status === 404 && ours) { roomGone('the room has closed'); throw new Error('the room has closed'); }
            if (!r.ok) throw j.error ? new Error(j.error) : roomDown();
            return j;
        }
        function mine(v) {
            if (!v) return v;
            v = Object.assign({}, v, { pin: pin(v) });
            if (!v.question && mineQ[v.id]) v.question = mineQ[v.id];
            if (v.complete && !kept.has(v.id) && LocalHouse.keep(v, room.name)) kept.add(v.id);
            return v;
        }
        return {
            async deal(b) {
                const share = !!room.share;   // this room's own choice, private unless the reader shares
                const j = await api('/deal', { spread: b.spread, positions: b.positions, reversals: b.reversals,
                                               question: share ? b.question : '', held: !share && !!b.question });
                if (b.question && !share) {
                    mineQ[j.reading.id] = b.question;
                    try { sessionStorage.setItem('tarot.roomQuestions', JSON.stringify(mineQ)); } catch (e) { /* fine */ }
                }
                return { reading: mine(j.reading) };
            },
            async turn(b) { return { reading: mine((await api('/turn', { readingId: b.id, position: b.position, by: room.name })).reading) }; },
            async current() {
                if (room && !room.up && Date.now() - Math.max(room.at || 0, room.tried || 0) > 8000) await roomRefresh();   // at most every 8 s while the line is down
                return { reading: room ? mine(room.state && room.state.reading) : null };
            },
            settings: (b) => api('/settings', b),
            close: () => api('/close', {}),
            readings: () => LocalHouse.readings(),
            reading: (id) => LocalHouse.reading(id),
            clear: () => LocalHouse.clear(),
        };
    })();
    let house = LOCAL ? LocalHouse : RemoteHouse;

    const spreadById = (id) => D.spreads.find((s) => s.id === id);
    function spreadOf(r) {
        const s = spreadById(r.spread);
        if (s && s.layout.length === r.positions.length) return s;
        // a reading from the first room (or a custom one): lay it out by count
        const n = r.positions.length;
        const by = { 1: 'one', 3: 'three', 6: 'deeper', 10: 'celtic' }[n];
        if (by) return Object.assign({}, spreadById(by), { name: s ? s.name : r.spread });
        const cols = Math.ceil(n / 2), w = Math.min(12, 70 / cols);
        return { name: r.spread, labels: false, layout: r.positions.map((_, i) =>
            [15 + (70 / cols) * ((i % cols) + 0.5), i < cols ? 8 : 40, w]) };
    }

    /* ------------------------------------------------------------ geometry */
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;' +
        'padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
    document.body.appendChild(probe);
    function insets() {
        const cs = getComputedStyle(probe);
        return { t: parseFloat(cs.paddingTop) || 0, r: parseFloat(cs.paddingRight) || 0,
                 b: parseFloat(cs.paddingBottom) || 0, l: parseFloat(cs.paddingLeft) || 0 };
    }
    function layout() {
        const W = window.innerWidth, H = window.innerHeight, ins = insets();
        // Only an upright screen gets "the table lies sideways". A near-square window (a desktop
        // browser, or an AI companion's) lays the mat out smaller, which still works (11/30).
        $('rotate').classList.toggle('on', W / H < 1);
        const aw = W - ins.l - ins.r, ah = H - ins.t - ins.b;
        const pad = Math.max(8, ah * 0.025);
        const sideMin = Math.max(86, ah * 0.24);
        const mh = Math.max(120, Math.min(ah - pad * 2, (aw - 2 * sideMin) / 1.5));
        const mw = mh * 1.5;
        const mx = ins.l + (aw - mw) / 2;
        const my = ins.t + (ah - mh) / 2;
        const gutter = (aw - mw) / 2;
        const side = Math.max(70, Math.min(gutter - 8, mh * 0.42));
        const lx = ins.l + (gutter - side) / 2;
        const rx = mx + mw + (gutter - side) / 2;
        const u = Math.min(Math.max(mh / 368, 0.85), 1.9);
        geo = { mx, my, mw, mh, side, lx, rx, u };
        const st = document.documentElement.style;
        for (const k of ['mx', 'my', 'mw', 'mh', 'side', 'lx', 'rx']) st.setProperty('--' + k, geo[k] + 'px');
        st.setProperty('--u', u.toFixed(3));
        placeDeck();
    }
    function deckBox(where) {
        const dw = Math.min(geo.mw * 0.123, geo.side - 12);
        const dh = dw * 1.5;
        if (where === 'center') return { x: geo.mx + geo.mw / 2 - dw / 2, y: geo.my + geo.mh * 0.2, w: dw, h: dh };
        return { x: geo.lx + geo.side / 2 - dw / 2, y: geo.my + geo.mh / 2 - dh / 2 - geo.mh * 0.03, w: dw, h: dh };
    }
    function placeDeck() {
        if (!geo) return;
        const b = deckBox(mode === 'setup' ? 'center' : 'side');
        const d = $('deck');
        d.style.left = b.x + 'px'; d.style.top = b.y + 'px'; d.style.width = b.w + 'px';
        const cap = $('deckcap');
        cap.style.left = geo.lx + 'px'; cap.style.width = geo.side + 'px'; cap.style.top = (b.y + b.h + 12) + 'px';
        const pr = $('prompt');
        pr.style.top = ((geo.mh * 0.2 + b.h + geo.mh * 0.035)) + 'px';
    }

    /* ------------------------------------------------------------ sound (11/30; silent until someone turns it on) */
    // Sounds exist only when deck.json lists them (the Booth's masters, encoded by arcana.py export).
    // Card sounds and music are separate choices, both off until chosen, remembered per browser.
    // Browsers allow sound only after a tap or a key, so nothing ever plays by itself.
    const Sound = (() => {
        // the Booth's mix (booth/dispatch-2026-11-30-tarot-sounds.md Return): linear gain per sound
        const LEVEL = { riffle: 0.18, slide: 0.14, flip: 0.20, seal: 0.10, music: 0.50 };
        let ctx = null, fxGain = null, musicGain = null, musicNode = null, musicStarting = false;
        const buffers = {};
        const has = () => !!(D && D.sounds && Object.keys(D.sounds).length);
        const hasMusic = () => has() && !!D.sounds.music;
        function context() {   // call from inside a tap or key handler
            if (!ctx) {
                const AC = window.AudioContext || window.webkitAudioContext;
                if (!AC) return null;
                ctx = new AC();
                fxGain = ctx.createGain(); fxGain.gain.value = 1; fxGain.connect(ctx.destination);
                musicGain = ctx.createGain(); musicGain.gain.value = 0; musicGain.connect(ctx.destination);
            }
            if (ctx.state === 'suspended' && !document.hidden) ctx.resume().catch(() => {});
            return ctx;
        }
        function load(src) {
            if (!buffers[src]) {
                buffers[src] = fetch(src).then((r) => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); })
                    .then((a) => new Promise((ok, no) => ctx.decodeAudioData(a, ok, no)));
                buffers[src].catch(() => { delete buffers[src]; });
            }
            return buffers[src];
        }
        function preload() {
            if (!ctx || !has()) return;
            for (const k of ['riffle', 'slide', 'flip', 'seal']) (D.sounds[k] || []).forEach((src) => load(src).catch(() => {}));
        }
        // Which take. With a seed [reading id, step], every screen in a room picks the same one: the
        // reading sets a starting take and each step moves one on, so neighbouring cards never sound
        // alike. Without one, any take but the last one played (the Booth's no-immediate-repeat advice;
        // Math.random is fine here, it's not the deal).
        const last = {};
        function pick(kind, list, seed) {
            let i;
            if (seed) {
                let h = 0x811c9dc5;   // FNV-1a of the reading's id
                for (let k = 0; k < seed[0].length; k++) { h ^= seed[0].charCodeAt(k); h = Math.imul(h, 0x01000193) >>> 0; }
                i = (h + seed[1]) % list.length;
            } else {
                i = Math.floor(Math.random() * list.length);
                if (list.length > 1 && i === last[kind]) i = (i + 1 + Math.floor(Math.random() * (list.length - 1))) % list.length;
            }
            last[kind] = i;
            return list[i];
        }
        // a card sound, `delay` ms from now, at the Booth's level for that sound
        async function play(kind, delay, seed) {
            if (!prefs.soundFx || !has() || !ctx || ctx.state !== 'running') return;
            const list = D.sounds[kind];
            if (!list || !list.length) return;
            const at = ctx.currentTime + Math.max(0, (delay || 0) / 1000);
            try {
                const buf = await load(pick(kind, list, seed));
                const n = ctx.createBufferSource(), g = ctx.createGain();
                g.gain.value = LEVEL[kind] != null ? LEVEL[kind] : 0.15;
                n.buffer = buf; n.connect(g); g.connect(fxGain);
                n.start(Math.max(at, ctx.currentTime));
            } catch (e) { /* a missing sound never stops the table */ }
        }
        // The loop plays the music's own recorded length. AAC adds 2112 frames of priming at the
        // start (and padding at the end); some browsers' decoders keep them, so skip the priming
        // when the decoded audio is longer than the music, and never loop the padding.
        async function musicOn() {
            if (!prefs.soundMusic || !hasMusic() || !ctx || musicNode || musicStarting) return;
            musicStarting = true;
            try {
                const m = D.sounds.music, buf = await load(m.src);
                if (!prefs.soundMusic || musicNode) return;
                const priming = buf.duration - m.seconds > 2112 / 48000 - 0.002 ? 2112 / 48000 : 0;
                const n = ctx.createBufferSource();
                n.buffer = buf; n.loop = true;
                n.loopStart = priming; n.loopEnd = Math.min(buf.duration, priming + m.seconds);
                n.connect(musicGain);
                n.start(0, priming);
                musicNode = n;
                const t = ctx.currentTime;
                musicGain.gain.cancelScheduledValues(t);
                musicGain.gain.setValueAtTime(musicGain.gain.value, t);
                musicGain.gain.linearRampToValueAtTime(LEVEL.music, t + 2.5);   // eases in, never jumps
            } catch (e) { /* no music, no harm */ } finally { musicStarting = false; }
        }
        function musicOff() {
            if (!musicNode || !ctx) return;
            const n = musicNode, t = ctx.currentTime;
            musicNode = null;
            musicGain.gain.cancelScheduledValues(t);
            musicGain.gain.setValueAtTime(musicGain.gain.value, t);
            musicGain.gain.linearRampToValueAtTime(0, t + 0.8);
            setTimeout(() => { try { n.stop(); } catch (e) { /* already stopped */ } }, 900);
        }
        // the first tap or key of a visit wakes the sound the person chose last time
        function unlock() {
            if (!has() || !(prefs.soundFx || prefs.soundMusic)) return;
            if (!context()) return;
            preload();
            musicOn();
        }
        function toggle(which) {
            if (which === 'music') prefs.soundMusic = !prefs.soundMusic; else prefs.soundFx = !prefs.soundFx;
            savePrefs();
            if ((prefs.soundFx || prefs.soundMusic) && context()) {
                preload();
                if (which === 'fx' && prefs.soundFx) play('flip');   // a soft "on"
            }
            if (prefs.soundMusic) musicOn(); else musicOff();
        }
        // a hidden page goes quiet; it comes back as it was
        function visible(on) {
            if (!ctx) return;
            if (!on) ctx.suspend().catch(() => {});
            else if (prefs.soundFx || prefs.soundMusic) ctx.resume().catch(() => {});
        }
        return { has, hasMusic, play, unlock, toggle, visible };
    })();

    /* ------------------------------------------------------------ the margin */
    const ICON = {
        history: '<svg viewBox="0 0 16 16"><path d="M2 3.5c2-1 4-1 6 .5 2-1.5 4-1.5 6-.5v9c-2-1-4-1-6 .5-2-1.5-4-1.5-6-.5z"/><path d="M8 4v9"/></svg>',
        fresh: '<svg viewBox="0 0 16 16"><path d="M8 1.5l1.4 4.4 4.6.1-3.7 2.8 1.4 4.4L8 10.5l-3.7 2.7 1.4-4.4L2 6l4.6-.1z"/></svg>',
        about: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.2"/><path d="M8 7.2v4.3M8 4.6v.4"/></svg>',
        fx: '<svg viewBox="0 0 16 16"><path d="M2.5 6v4h2.6L8.5 13V3L5.1 6z"/><path class="on" d="M10.6 5.6a3.4 3.4 0 0 1 0 4.8M12.4 3.9a5.8 5.8 0 0 1 0 8.2"/><path class="off" d="M10.5 6l4 4M14.5 6l-4 4"/></svg>',
        music: '<svg viewBox="0 0 16 16"><path d="M6 12.2V3.6l7-1.6v8.4"/><circle cx="4.4" cy="12.2" r="1.7"/><circle cx="11.4" cy="10.4" r="1.7"/><path class="off" d="M2 2l12 12"/></svg>',
    };
    const TOOL_LABEL = { history: 'Past readings', fresh: 'New reading', about: 'About this deck' };
    const tools = (list) => '<div class="tools">' + list.map((k) =>
        `<button type="button" class="tool" data-tool="${k}" aria-label="${TOOL_LABEL[k]}" title="${TOOL_LABEL[k]}">${ICON[k]}<span class="t">${TOOL_LABEL[k]}</span></button>`
    ).join('') + '</div>';
    // The two sound toggles sit in the left margin's bottom corner (empty in every mode), level with
    // the right margin's tools, so sound never crowds the spreads or a Celtic Cross list. Only when
    // the deck has sounds; both start off.
    function soundTool(k) {
        const on = k === 'fx' ? !!prefs.soundFx : !!prefs.soundMusic;
        const name = k === 'fx' ? 'Card sounds' : 'Music';
        return `<button type="button" class="tool${on ? '' : ' off'}" data-tool="${k}" aria-pressed="${on}" aria-label="${name}" ` +
               `title="${name}: ${on ? 'on' : 'off'}">${ICON[k]}<span class="t">${name}</span></button>`;
    }
    function renderSoundbar() {
        if (!Sound.has()) return;
        let bar = $('soundbar');
        if (!bar) {
            bar = document.createElement('div');
            bar.id = 'soundbar'; bar.setAttribute('role', 'group'); bar.setAttribute('aria-label', 'Sound');
            $('table').appendChild(bar);
        }
        bar.innerHTML = soundTool('fx') + (Sound.hasMusic() ? soundTool('music') : '');
    }

    function renderSide() {
        const side = $('side');
        if (mode === 'setup' && room && !room.key) {   // a guest: the reader deals
            side.innerHTML = '<div class="side-h">A room</div>' +
                `<div class="side-q">waiting for ${esc(room.state && room.state.room ? room.state.room.reader : 'the reader')} to deal</div>` +
                roomPill() + tools(['history', 'about']);
            $('deckcap').textContent = '';
            return;
        }
        if (mode === 'setup') {
            side.innerHTML = '<div class="side-h">Spreads</div><ul class="spreads">' +
                D.spreads.map((s) => `<li><button type="button" data-spread="${escA(s.id)}" aria-pressed="${s.id === prefs.spread}" ` +
                    `aria-label="Spread: ${escA(s.name)}">${esc(s.name)}</button></li>`).join('') + '</ul>' +
                `<button type="button" class="revs" data-revs aria-label="${prefs.reversals ? 'Reversals on' : 'Upright only'}">` +
                `${prefs.reversals ? 'reversals on' : 'upright only'}</button>` +
                (room ? roomPill() : LOCAL ? `<button type="button" class="revs" data-companion aria-label="${prefs.companion ? 'Companion: ' + escA(prefs.companion) : 'Read with a companion'}">` +
                         `${prefs.companion ? 'with ' + esc(prefs.companion) : 'read with a companion'}</button>` : '') +
                (LOCAL && !room && WHO === 'companion' ? '<div class="revs">seated as the companion</div>' : '') +
                tools(LOCAL ? ['history', 'about'] : ['history']);
            $('deckcap').textContent = '';
            return;
        }
        const r = shown, sp = spreadOf(r);
        const n = r.positions.length, turned = r.positions.filter((p) => p.turned).length;
        let html = `<div class="side-h">${esc(sp.name)}</div>`;
        html += `<div class="side-q">${r.question ? '“' + esc(r.question) + '”'
            : `<span style="opacity:.7">${r.held ? esc(by(r.dealtBy)) + (by(r.dealtBy) === 'you' ? ' are' : ' is') + ' holding a question' : 'no question, open hands'}</span>`}</div>`;
        html += `<div class="side-n">${turned === n ? 'every card turned' : turned + ' of ' + n + ' turned'}</div>`;
        html += `<div class="side-note">${esc(note)}</div>`;
        html += sealLine(r);
        if (!sp.labels) {
            html += '<ol class="poslist">' + r.positions.map((p, i) =>
                `<li><b>${i + 1}</b>${esc(p.label)}${p.turned ? ' · <span>' + esc(D.cards[p.card].name) + (p.reversed ? ', reversed' : '') + '</span>' : ''}</li>`
            ).join('') + '</ol>';
        }
        if (!following) html += '<div class="side-n">an earlier reading</div><button type="button" class="back-now" data-now aria-label="Back to now">back to now</button>';
        if (room) html += roomPill();
        else if (LOCAL && prefs.companion) {
            const other = WHO === 'companion' ? 'you' : 'companion';
            html += `<button type="button" class="revs" data-seat="${other}" aria-label="Turn as ${other === 'you' ? (WHO === 'companion' ? 'the reader' : 'yourself') : escA(prefs.companion)}">` +
                    `turning as ${WHO === 'companion' ? esc(prefs.companion) : 'you'}</button>`;
        }
        if (LOCAL && r.positions.some((p) => p.turned)) {
            html += '<button type="button" class="revs" data-copy aria-label="Copy this reading for your AI">copy for your AI</button>';
        }
        html += tools(['history', 'fresh']);
        side.innerHTML = html;
        $('deckcap').textContent = (78 - n) + ' left';
    }
    function sealLine(r) {
        const short = esc(r.seal.slice(0, 6));
        if (!r.complete) return `<div class="seal" title="Sealed before anyone saw: ${escA(r.seal)}"><b></b>sealed · ${short}</div>`;
        const verdict = window.ArcanaSeal.check(r, r.pin);
        if (verdict === 'true') return `<div class="seal open" title="The seal matches the cards: they were set before anyone saw them"><b></b>seal opened · true</div>`;
        if (verdict === 'matches') return `<div class="seal open" title="This browser arrived after the cards were turned, so it never saw the seal beforehand. The cards do match it."><b></b>cards match the seal</div>`;
        return `<div class="seal bad"><b></b>the seal doesn't match; tell the fox</div>`;
    }

    /* ------------------------------------------------------------ the prompt */
    function renderPrompt() {
        const pr = $('prompt');
        if (room && !room.key) {
            pr.innerHTML = `${esc(room.state && room.state.room ? room.state.room.reader : 'the reader')} will deal<small>the cards appear here</small>`;
            pr.setAttribute('aria-label', 'Waiting for the reader to deal');
            return;
        }
        const where = room && question ? (room.share ? 'shared with the room · ' : 'just for you · ') : '';
        pr.innerHTML = question
            ? `<span class="q">“${esc(question)}”</span><small>${where}then tap the deck</small>`
            : 'hold a question, or don’t<small>then tap the deck</small>';
        pr.setAttribute('aria-label', question ? 'Change the question' : 'Hold a question');
    }

    /* ------------------------------------------------------------ cards on the mat */
    function clearMat() { $('mat').querySelectorAll('.slot, .lbl, .badge').forEach((e) => e.remove()); }
    function buildSlots(r, flyFrom) {
        clearMat();
        const mat = $('mat'), sp = spreadOf(r);
        r.positions.forEach((p, i) => {
            const [x, y, w, rot] = sp.layout[i];
            const slot = document.createElement('button');
            slot.type = 'button';
            slot.className = 'slot' + (rot === 90 ? ' cross' : '');
            slot.dataset.i = i;
            slot.style.left = (x - w / 2) + '%';
            slot.style.top = y + '%';
            slot.style.width = w + '%';
            if (rot === 90) slot.style.zIndex = 3;
            slot.innerHTML = `<div class="rot"><div class="flip"><img class="back" alt="" draggable="false" src="${D.back.s}">` +
                '<img class="face" alt="" draggable="false"></div></div>';
            mat.appendChild(slot);
            if (sp.labels) {
                const l = document.createElement('div');
                l.className = 'lbl'; l.id = 'lbl-' + i;
                l.style.left = (x - w * 0.8) + '%'; l.style.width = (w * 1.6) + '%';
                l.style.top = (y + w * 2.25 + 1.8) + '%';
                mat.appendChild(l);
            } else {
                const b = document.createElement('div');
                b.className = 'badge'; b.textContent = i + 1;
                if (rot === 90) {
                    // a crossing card is as wide as a card is tall: badge at its right end, mid-height
                    b.style.left = (x + w * 0.75 - 1.2) + '%';
                    b.style.top = (y + w * 2.25 / 2 - 2.6) + '%';
                } else {
                    b.style.left = (x + w / 2 - 2.2) + '%';
                    b.style.top = (y - 2.2) + '%';
                }
                mat.appendChild(b);
            }
        });
        if (flyFrom) {
            const slots = [...mat.querySelectorAll('.slot')];
            const fc = { x: flyFrom.left + flyFrom.width / 2, y: flyFrom.top + flyFrom.height / 2 };
            slots.forEach((s) => {
                const b = s.getBoundingClientRect();
                const sc = flyFrom.width / b.width;
                s.style.transition = 'none';
                // no turning a card mid-flight: a tap (or an AI's click by label) lands on the mat instead
                s.style.pointerEvents = 'none';
                s.style.transform = `translate(${fc.x - (b.left + b.width / 2)}px, ${fc.y - (b.top + b.height / 2)}px) scale(${sc})`;
            });
            void mat.offsetWidth;
            slots.forEach((s, i) => {
                Sound.play('slide', 560 + i * 110, [r.id, i]);   // each card lands about 0.56 s into its flight
                s.style.transition = `transform .75s cubic-bezier(.2,.75,.25,1) ${i * 0.11}s`;
                s.style.transform = '';
                setTimeout(() => { s.style.transition = ''; s.style.pointerEvents = ''; }, 800 + i * 110);
            });
        }
    }
    function lower(s) { return s ? s.charAt(0).toLowerCase() + s.slice(1) : s; }
    // in a room where only the reader turns, a guest's face-down card says so
    function turnHint() {
        const st = room && room.state && room.state.room;
        return st && !room.key && st.guestsMayTurn === false ? esc(st.reader) + ' turns' : 'tap to turn';
    }
    function by(who) { return who === WHO ? 'you' : NAME[who]; }
    // refresh only the hints under face-down cards (12/01: a room update used to repaint the whole
    // reading without animation, and caught a card mid-flip, so it popped face up instead of turning)
    function relabel() {
        if (!shown) return;
        shown.positions.forEach((p, i) => {
            const lbl = $('lbl-' + i);
            if (!p.turned && lbl) lbl.innerHTML = `${esc(lower(p.label))}<small>${turnHint()}</small>`;
        });
    }

    function paint(r, prev, animate) {
        const mat = $('mat');
        r.positions.forEach((p, i) => {
            const slot = mat.querySelector(`.slot[data-i="${i}"]`);
            if (!slot) return;
            const lbl = $('lbl-' + i);
            if (!p.turned) {
                slot.classList.add('ready');
                slot.setAttribute('aria-label', `Turn card ${i + 1}: ${p.label}`);
                if (lbl) lbl.innerHTML = `${esc(lower(p.label))}<small>${turnHint()}</small>`;
                return;
            }
            const card = D.cards[p.card];
            if (!slot.classList.contains('turned')) {
                const face = slot.querySelector('img.face');
                face.classList.toggle('rev', !!p.reversed);
                face.src = card.art.s;
                const flip = () => { slot.classList.remove('ready'); slot.classList.add('turned'); };
                if (animate) {
                    if (p.turnedBy !== WHO) {
                        slot.classList.add('fox-turn');
                        note = `${NAME[p.turnedBy]} turned ${card.name}`;
                        clearTimeout(paint.t); paint.t = setTimeout(() => { note = ''; if (shown) renderSide(); }, 6000);
                    }
                    // flip on the next frame; if frames are paused (some devices, hidden
                    // previews), flip anyway, so a turned card is never left face down
                    let done = false;
                    slot.dataset.flipping = '1';   // an animated flip is on its way (see the else below)
                    // two takes on from its landing, so a card's turn doesn't echo how it landed
                    const go = () => { if (!done) { done = true; delete slot.dataset.flipping; Sound.play('flip', 0, [r.id, i + 2]); flip(); } };
                    Promise.race([face.decode ? face.decode().catch(() => {}) : Promise.resolve(), wait(1500)])
                        .then(() => { requestAnimationFrame(go); setTimeout(go, 400); });
                } else if (!slot.dataset.flipping) {   // a still repaint never cuts an animated flip short
                    const f = slot.querySelector('.flip');
                    f.style.transition = 'none'; flip(); void f.offsetWidth; f.style.transition = '';
                }
            }
            slot.setAttribute('aria-label', `${p.label}: ${card.name}${p.reversed ? ', reversed' : ''}. Look closer`);
            if (lbl) lbl.innerHTML = `${esc(lower(p.label))}<small>${p.reversed ? 'reversed · ' : ''}turned by ${esc(by(p.turnedBy))}</small>`;
        });
    }

    /* ------------------------------------------------------------ modes */
    function setMode(m) {
        mode = m;
        const d = $('deck');
        if (m === 'setup') {
            clearMat();
            $('prompt').style.display = '';
            renderPrompt();
            d.classList.remove('empty');
            d.removeAttribute('aria-hidden');
            d.setAttribute('aria-label', 'Shuffle and deal');
        } else {
            $('prompt').style.display = 'none';
            d.classList.add('empty');
            d.setAttribute('aria-hidden', 'true');
        }
        placeDeck();
        renderSide();
    }
    function show(r, opts) {
        opts = opts || {};
        const prev = shown && r && shown.id === r.id ? shown : null;
        if (!r) { shown = null; setMode('setup'); return; }
        const from = opts.deal ? $('deck').getBoundingClientRect() : null;
        shown = r;
        if (mode !== 'reading') setMode('reading');
        if (!prev || opts.fresh) buildSlots(r, from);
        paint(r, prev, !!prev);
        renderSide();
        // the last card of a live reading just turned and the seal opened true: one quiet sound
        if (prev && !prev.complete && r.complete && window.ArcanaSeal.check(r, r.pin) === 'true') Sound.play('seal', 950);
        if (closeAt >= 0 && $('close').classList.contains('on')) openClose(closeAt);
    }

    /* ------------------------------------------------------------ actions */
    async function deal() {
        if (busy || !D || mode !== 'setup') return;
        if (room && !room.key) { err('the reader deals in this room'); return; }
        busy = true;
        const sp = spreadById(prefs.spread) || spreadById('us');
        const d = $('deck');
        d.classList.add('shuffling');
        Sound.play('riffle');
        const t0 = Date.now();
        try {
            const j = await house.deal({ spread: sp.id, positions: sp.positions, question,
                                           reversals: prefs.reversals, by: WHO });
            await wait(Math.max(0, 1150 - (Date.now() - t0)));   // let the riffle finish
            d.classList.remove('shuffling');
            following = true; question = '';
            show(j.reading, { fresh: true, deal: true });
        } catch (e) {
            d.classList.remove('shuffling');
            err('The deal didn’t go through: ' + e.message);
        } finally { busy = false; }
    }
    async function turn(i) {
        if (!shown || busy) return;
        const p = shown.positions[i];
        if (p.turned) { openClose(i); return; }
        busy = true;
        try { show((await house.turn({ id: shown.id, position: i, by: WHO })).reading); }
        catch (e) { err('That card wouldn’t turn: ' + e.message); }
        finally { busy = false; }
    }
    function turnNext() {
        if (!shown) return;
        const i = shown.positions.findIndex((p) => !p.turned);
        if (i >= 0) turn(i);
    }
    function freshReading() {
        if (shown) setAside(shown.id);
        following = true; shown = null; closeAll();
        setMode('setup');
    }

    /* ------------------------------------------------------------ surfaces */
    // Was the last thing the person did a key press? Then focus moves into a dialog and back out with
    // them. A tap leaves focus alone, so Space keeps meaning "deal / turn the next card".
    let viaKeys = false;
    document.addEventListener('keydown', () => { viaKeys = true; Sound.unlock(); }, true);
    document.addEventListener('pointerdown', () => { viaKeys = false; Sound.unlock(); }, true);
    const openers = {};
    const focusables = (el) => [...el.querySelectorAll('button, input, textarea, a[href]')]
        .filter((x) => !x.disabled && x.getClientRects().length);
    function open(id) {
        const s = $(id);
        if (!s.classList.contains('on')) openers[id] = viaKeys ? document.activeElement : null;
        s.classList.add('on');
        if (viaKeys) setTimeout(() => { if (!s.contains(document.activeElement)) { const f = focusables(s)[0]; if (f) f.focus(); } }, 60);
    }
    function close(id) {
        const s = $(id), was = s.classList.contains('on');
        s.classList.remove('on');
        if (id === 'close') closeAt = -1;
        const o = openers[id]; openers[id] = null;
        if (was && o && o !== document.body && document.contains(o)) o.focus({ preventScroll: true });
    }
    function trapTab(e) {
        const s = SURFACES.map((id) => $(id)).find((x) => x.classList.contains('on'));
        const f = s ? focusables(s) : [];
        if (!f.length) return;
        const i = f.indexOf(document.activeElement);
        if (e.shiftKey ? i <= 0 : (i < 0 || i === f.length - 1)) { e.preventDefault(); f[e.shiftKey ? f.length - 1 : 0].focus(); }
    }
    function closeAll() { SURFACES.forEach(close); }
    const SURFACES = ['close', 'history', 'ask', 'companion'].filter((id) => $(id));
    const anyOpen = () => SURFACES.some((id) => $(id).classList.contains('on'));

    function openClose(i) {
        const p = shown && shown.positions[i];
        if (!p || !p.turned) return;
        closeAt = i;
        const c = D.cards[p.card];
        const img = $('close-img');
        img.src = c.art.l; img.alt = c.name + (p.reversed ? ', reversed' : '');
        img.classList.toggle('rev', !!p.reversed);
        $('close-pos').textContent = lower(p.label);
        $('close-name').textContent = c.name;
        $('close-rev').textContent = p.reversed ? 'reversed' : '';
        $('close-astro').innerHTML = `<span class="g">${Array.from(c.glyph).map((g) => g + TEXT).join('')}</span>${esc(c.astroLine)}`;
        let more = '';
        if (c.arcana === 'major') more = `${c.numeral} · <span class="g">${c.hebrewGlyph}</span>${esc(c.hebrew)} · path ${c.path}`;
        else if (c.thothTitle) more = `Thoth title: ${esc(c.thothTitle)}`;
        else if (c.rank === 'Ace') more = `${esc(c.element)}, at its root`;
        else more = `${esc(c.rank)} of ${esc(c.suit)} · ${esc(c.element)}`;
        $('close-more').innerHTML = more;
        $('close-by').textContent = 'turned by ' + by(p.turnedBy);
        const mean = $('close-meaning');
        if (mean) {
            const m = c.meaning;
            mean.innerHTML = m ? `<div class="keys">${m.keys.map(esc).join(' · ')}</div><p>${esc(p.reversed ? m.rev : m.up)}</p>` : '';
        }
        const turnedIdx = shown.positions.map((q, k) => (q.turned ? k : -1)).filter((k) => k >= 0);
        const at = turnedIdx.indexOf(i);
        $('close-prev').disabled = at <= 0;
        $('close-next').disabled = at < 0 || at >= turnedIdx.length - 1;
        $('close-prev').onclick = () => openClose(turnedIdx[at - 1]);
        $('close-next').onclick = () => openClose(turnedIdx[at + 1]);
        open('close');
    }
    async function openHistory() {
        open('history');
        const list = $('history-list');
        list.innerHTML = '<p class="empty">gathering…</p>';
        try {
            const j = await house.readings();
            list.innerHTML = j.readings.length ? j.readings.map((r) => {
                const sp = spreadById(r.spread);
                const when = new Date(r.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
                return `<button type="button" class="item" data-reading="${escA(r.id)}" aria-label="Open the reading from ${escA(when)}">` +
                    `<small>${esc(when)} · ${esc(sp ? sp.name : r.spread)} · ${r.turned} of ${r.cards} turned</small>` +
                    `${r.question ? '“' + esc(r.question) + '”' : '<i>no question</i>'}</button>`;
            }).join('') + (LOCAL ? '<button type="button" class="pill clear" data-clear aria-label="Clear history">clear history</button>' +
                '<p class="empty small">readings are kept only in this browser</p>' : '')
                : '<p class="empty">no readings yet</p>';
        } catch (e) { list.innerHTML = '<p class="empty">couldn’t reach the house: ' + esc(e.message) + '</p>'; }
    }
    function openAsk() {
        $('ask-text').value = question;
        open('ask');
        setTimeout(() => $('ask-text').focus(), 50);
    }
    function keepAsk(text) {
        question = (text || '').trim().slice(0, 500);
        close('ask'); renderPrompt();
    }

    /* ------------------------------------------------------------ a companion (public table) */
    function openCompanion(way) {
        $('companion-name').value = prefs.companion;
        if (ROOMS && $('companion-ways')) $('companion-ways').hidden = false;
        setWay(way || (room ? 'room' : 'here'));
        open('companion');
        const hereSide = $('companion-here');
        if (!room) setTimeout(() => { const f = hereSide && hereSide.hidden ? $('room-name') : $('companion-name'); if (f) f.focus(); }, 50);
    }
    function keepCompanion(name) {
        prefs.companion = (name || '').trim().slice(0, 40);
        savePrefs(); close('companion');
        if (!prefs.companion && WHO === 'companion') setSeat('you');
        renderSide();
    }
    function readingText(r) {
        const sp = spreadOf(r);
        const when = new Date(r.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
        const lines = [`Cow & Fox Tarot · a reading (${when})`, `Spread: ${sp.name}`,
                       // a question held privately in a room stays out of the copy, even the reader's own
                       `Question: ${r.held ? 'held privately' : r.question ? '“' + r.question + '”' : 'none, open hands'}`, ''];
        r.positions.forEach((p, i) => {
            if (!p.turned) { lines.push(`${i + 1}. ${p.label}: still face down`); return; }
            const c = D.cards[p.card];
            lines.push(`${i + 1}. ${p.label}: ${c.name}${p.reversed ? ' (reversed)' : ''} · ${c.astroLine}` +
                       (c.meaning ? ` · ${c.meaning.keys.join(', ')}` : ''));
            if (c.meaning) lines.push(`   ${p.reversed ? c.meaning.rev : c.meaning.up}`);
        });
        // who dealt is the reading's own fact (a room's readings carry a room- id), not where this tab is now;
        // inviting someone to a live room is the room's two link buttons' job, never a copy's
        const dealer = /^room-/.test(r.id) ? 'a room’s' : 'my device’s';
        lines.push('', `Dealt by ${dealer} own randomness and sealed before anyone saw it (seal ${r.seal.slice(0, 12)}).` +
                   (r.complete ? ' Every card is turned.' : ''),
                   'If you are an AI reading with me: these are the cards on my table. Please read them as they are and don’t add others.');
        return lines.join('\n');
    }
    async function copyReading() {
        note = (await copyText(readingText(shown))) ? 'copied: paste it to your AI' : 'couldn’t copy here; try once more';
        renderSide();
        clearTimeout(copyReading.t); copyReading.t = setTimeout(() => { note = ''; if (shown) renderSide(); }, 4000);
    }
    // true only when the text really reached the clipboard
    async function copyText(text) {
        try { await navigator.clipboard.writeText(text); return true; }
        catch (e) {
            const ta = document.createElement('textarea');
            ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
            document.body.appendChild(ta); ta.select();
            let ok = false;
            try { ok = document.execCommand('copy'); } catch (e2) { /* nothing more to try */ }
            ta.remove();
            return ok;
        }
    }

    /* ------------------------------------------------------------ rooms (public table) */
    const CODE_ABC = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';   // the room's alphabet: no I, L, O, U
    function normCode(v) {
        const c = String(v || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
        return c.length === 8 && [...c].every((ch) => CODE_ABC.includes(ch)) ? c : null;
    }
    const roomShow = (c) => c.slice(0, 4) + '-' + c.slice(4);
    // the reader's key for each room they opened stays in this browser (it's what lets them deal)
    function roomKeys() { try { return JSON.parse(localStorage.getItem('tarot.roomKeys') || '{}'); } catch (e) { return {}; } }
    function saveRoomKey(code, key) {
        const k = roomKeys();
        if (key) k[code] = key; else delete k[code];
        const codes = Object.keys(k);
        while (codes.length > 12) delete k[codes.shift()];
        try { localStorage.setItem('tarot.roomKeys', JSON.stringify(k)); } catch (e) { /* fine */ }
    }
    function roomPill() {
        const n = room.state && room.state.room ? room.state.room.here.length : 0;
        return `<button type="button" class="revs" data-companion aria-label="Room ${room.display}${n ? ', ' + n + ' at the table' : ''}">` +
               `room · ${room.display}${n > 1 ? ' · ' + n + ' here' : ''}</button>`;
    }
    function roomConnect() {
        if (!room) return;
        clearTimeout(room.t);
        try { if (room.ws) room.ws.close(1000); } catch (e) { /* fine */ }
        const ws = new WebSocket(`${ROOMS.replace(/^http/, 'ws')}/api/rooms/${room.code}/ws?name=${encodeURIComponent(room.name)}`);
        room.ws = ws;
        const panel = () => { if ($('companion') && $('companion').classList.contains('on')) renderRoomPanel(); };
        ws.onopen = () => { if (room && room.ws === ws) { const was = room.retry; room.up = true; room.retry = 0; if (was >= 3) panel(); } };
        ws.onmessage = (e) => {
            if (!room || room.ws !== ws) return;
            let m; try { m = JSON.parse(e.data); } catch (x) { return; }   // 'pong'
            if (m.type === 'closed') return roomGone(m.why === 'the reader closed the room' && room.key ? 'you closed the room' : m.why);
            if (m.state) roomState(m.state);
        };
        ws.onclose = (e) => {
            if (!room || room.ws !== ws) return;
            room.up = false;
            if (e.code === 4000) return roomGone(e.reason || 'the room has closed');
            // a sleeping phone drops the line; come back gently (and at once when the page is seen again)
            if (!document.hidden) room.t = setTimeout(roomConnect, Math.min(15000, 1000 * 2 ** Math.min(4, room.retry++)));
            if (room.retry === 3) panel();   // a few tries without an answer: say so (once), and keep trying
        };
    }
    function roomState(st) {
        if (!room) return;
        room.state = st; room.at = Date.now();
        if (mode === 'setup') { renderPrompt(); renderSide(); }
        else relabel();   // who may turn can change mid-reading: the face-down hints only, never a card
        if ($('companion') && $('companion').classList.contains('on')) renderRoomPanel();
        poll();
    }
    async function roomRefresh() {
        if (!room) return;
        room.tried = Date.now();
        try {
            const { r, j, ours } = await roomFetch(`${ROOMS}/api/rooms/${room.code}`, { cache: 'no-store' });
            if (r.status === 404 && ours) return roomGone('the room has closed');
            if (r.ok && ours) { room.state = j; room.at = Date.now(); }
        } catch (e) { /* offline for a moment: after a few tries the room side says so */ }
        if (room && !room.up && !document.hidden) roomConnect();
    }
    // this tab's seat: the room, the name, and this room's own question-sharing choice
    function saveSeat() {
        if (!room) return;
        try { sessionStorage.setItem('tarot.room', JSON.stringify({ code: room.code, name: room.name, share: !!room.share })); } catch (e) { /* fine */ }
    }
    // once seated, the invitation leaves the address bar (and so any later referrer or reshare)
    function stripJoinParams() {
        if (!params.get('room') && !params.get('name')) return;
        const u = new URL(location.href);
        u.searchParams.delete('room'); u.searchParams.delete('name');
        history.replaceState(null, '', u.pathname + u.search + u.hash);
    }
    function enterRoom(code, name, key, st, share) {
        if (room) { clearTimeout(room.t); try { if (room.ws) room.ws.close(1000); } catch (e) { /* fine */ } }
        else prevWho = WHO;
        room = { code, display: roomShow(code), name, key, state: st, share: !!share, up: false, at: Date.now(), retry: 0 };
        WHO = name; house = RoomHouse;
        saveSeat();
        stripJoinParams();
        shown = null; following = true;
        house.current().then((j) => {
            if (j.reading && j.reading.id !== dismissed) show(j.reading, { fresh: true });
            else setMode('setup');
        });
        renderRoomPanel();
        roomConnect();
    }
    function leaveRoom(why) {
        if (!room) return;
        const r = room; room = null;
        clearTimeout(r.t);
        try { if (r.ws) r.ws.close(1000, 'left'); } catch (e) { /* fine */ }
        try { sessionStorage.removeItem('tarot.room'); } catch (e) { /* fine */ }
        stripJoinParams();
        house = LocalHouse; WHO = prevWho || 'you'; prevWho = null;
        shown = null; following = true; closeAll();
        setMode('setup');
        if (why) err(why);
    }
    function roomGone(why) {
        if (!room) return;
        saveRoomKey(room.code, null);
        leaveRoom(why || 'the room has closed');
    }
    async function openRoom(name) {
        const { r, j } = await roomFetch(`${ROOMS}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
        if (!r.ok) throw j.error ? new Error(j.error) : roomDown();
        saveRoomKey(j.code, j.key);
        enterRoom(j.code, j.state.room.reader, j.key, j.state, false);   // a new room always starts private
    }
    async function joinRoom(code, name, share) {
        const c = normCode(code);
        if (!c) throw new Error('a room code is eight letters and numbers');
        const { r, j, ours } = await roomFetch(`${ROOMS}/api/rooms/${c}`, { cache: 'no-store' });
        if (!r.ok) throw r.status === 404 && ours ? new Error('no open room has that code') : j.error ? new Error(j.error) : roomDown();
        const key = roomKeys()[c] || '';
        let who = key ? j.room.reader : ((name || '').trim().slice(0, 40) || 'a guest');
        if (!key && who === j.room.reader) who = who.slice(0, 32) + ' (guest)';   // room for the suffix at 40 too
        enterRoom(c, who, key, j, !!share);
    }
    const armed = () => !!(room && room.armedAt && Date.now() - room.armedAt < 6000);
    function setWay(way) {
        if (!$('companion-room')) return;
        const room_ = way === 'room';
        $('companion-here').hidden = room_;
        $('companion-room').hidden = !room_;
        $('companion').querySelectorAll('[data-way]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.way === way)));
        if (room_) renderRoomPanel();
    }
    function renderRoomPanel() {
        const el = $('companion-room');
        if (!el) return;
        // a live update (someone arrives) re-draws this side: keep the focused control and anything typed
        const f = document.activeElement;
        const focusKey = f && el.contains(f) ? (f.id ? '#' + f.id
            : ['data-room-copy', 'data-room-turns', 'data-room-q', 'data-room-leave', 'data-room-open', 'data-room-join']
                .filter((k) => f.hasAttribute(k)).map((k) => `[${k}${f.getAttribute(k) ? '="' + f.getAttribute(k) + '"' : ''}]`)[0]) : null;
        const typed = { name: $('room-name') ? $('room-name').value : null, code: $('room-code') ? $('room-code').value : '' };
        renderRoomPanelInner(el);
        if ($('room-name')) $('room-name').value = typed.name != null ? typed.name : (prefs.roomName || '');
        if ($('room-code') && typed.code) $('room-code').value = typed.code;
        // the focused control may be gone (Join, after joining): then the room side's first control
        if (focusKey) { const g = el.querySelector(focusKey) || focusables(el)[0]; if (g) g.focus({ preventScroll: true }); }
    }
    function renderRoomPanelInner(el) {
        if (!room) {
            el.innerHTML = '<p>Anyone, anywhere: a friend far away, or an AI that can use a browser. Open a room and share its code.</p>' +
                '<input id="room-name" maxlength="40" aria-label="Your name" placeholder="your name" autocomplete="off">' +
                '<div class="row"><button type="button" class="pill solid" data-room-open aria-label="Open a room">Open a room</button></div>' +
                '<div class="row join"><input id="room-code" maxlength="9" aria-label="Room code" placeholder="or a room code" ' +
                'autocapitalize="characters" autocomplete="off" spellcheck="false">' +
                '<button type="button" class="pill" data-room-join aria-label="Join the room">Join</button></div>';
            return;
        }
        const st = room.state && room.state.room, reader = !!room.key;
        const here = st ? st.here : [];
        el.innerHTML = `<div class="code" aria-label="Room code ${room.display}">${room.display}</div>` +
            `<p class="here">${here.length ? 'at the table: ' + here.map(esc).join(', ') : 'nobody at the table yet'}</p>` +
            '<div class="row"><button type="button" class="pill solid" data-room-copy="link" aria-label="Copy the room link">copy the link</button>' +
            '<button type="button" class="pill" data-room-copy="ai" aria-label="Copy a link for a chat AI">link for a chat AI</button></div>' +
            (reader ? '<div class="row opts">' +
                `<button type="button" class="revs" data-room-turns aria-label="${st && st.guestsMayTurn ? 'Guests may turn cards; tap so only you turn them' : 'Only you turn cards; tap to let guests turn them'}">` +
                `${st && st.guestsMayTurn ? 'guests may turn cards' : 'only you turn cards'}</button>` +
                `<button type="button" class="revs" data-room-q aria-label="${room.share ? 'Your question is shared with this room; tap to keep it private' : 'Your question stays private in this room; tap to share it'}">` +
                `${room.share ? 'your question is shared' : 'your question stays private'}</button></div>` : '') +
            `<div class="row"><button type="button" class="pill" data-room-leave aria-label="${reader ? 'Close the room' : 'Leave the room'}">` +
            `${!reader ? 'leave the room' : armed() ? 'tap again to close it for everyone' : 'close the room'}</button></div>` +
            `<p class="small">${!room.up && room.retry >= 3 ? 'the room isn’t answering right now; still trying. Your own table still works'
                : reader ? 'the room erases itself a day after the last turn, or when you close it' : 'seated as ' + esc(room.name)}</p>`;
    }
    async function roomAct(fn) {
        if (busy) return;
        busy = true;
        try { await fn(); } catch (e) { err(e.message); } finally { busy = false; }
    }

    /* ------------------------------------------------------------ following the table together */
    async function poll() {
        if (document.hidden || busy || !D) return;
        try {
            const cur = (await house.current()).reading;
            if (!cur) return;
            if (!shown) {
                if (following && !cur.complete && cur.id !== dismissed) {
                    if (cur.dealtBy !== WHO) note = `${NAME[cur.dealtBy]} dealt a new reading`;
                    show(cur, { fresh: true, deal: true });
                }
            } else if (following && cur.id !== shown.id) {
                if (cur.dealtBy !== WHO) note = `${NAME[cur.dealtBy]} dealt a new reading`;
                show(cur, { fresh: true, deal: true });
            } else if (cur.id === shown.id && cur.positions.some((p, i) => p.turned !== shown.positions[i].turned)) {
                show(cur);
            }
        } catch (e) { /* the next poll tries again */ }
    }
    async function backToNow() {
        following = true;
        const cur = (await house.current().catch(() => ({}))).reading;
        if (cur && !cur.complete && cur.id !== dismissed) show(cur, { fresh: true });
        else { if (cur && cur.complete) setAside(cur.id); shown = null; setMode('setup'); }
    }

    /* ------------------------------------------------------------ wiring */
    document.addEventListener('click', (ev) => {
        const t = ev.target;
        // a tap/click lets go of focus, so Space keeps meaning "turn the next card";
        // keyboard activation (detail 0) keeps focus where the person put it
        const slot = t.closest('.slot'); if (slot) { if (ev.detail > 0) slot.blur(); return turn(+slot.dataset.i); }
        if (t.closest('#deck')) { if (ev.detail > 0) $('deck').blur(); return deal(); }
        if (t.closest('#prompt')) return (room && !room.key) ? undefined : openAsk();
        const sp = t.closest('[data-spread]');
        if (sp) { prefs.spread = sp.dataset.spread; savePrefs(); return renderSide(); }
        if (t.closest('[data-revs]')) { prefs.reversals = !prefs.reversals; savePrefs(); return renderSide(); }
        const tool = t.closest('[data-tool]');
        if (tool) {
            if (tool.dataset.tool === 'about') { location.href = 'about.html'; return; }
            if (tool.dataset.tool === 'fx' || tool.dataset.tool === 'music') { Sound.toggle(tool.dataset.tool); return renderSoundbar(); }
            return tool.dataset.tool === 'history' ? openHistory() : freshReading();
        }
        if (t.closest('[data-companion]')) return openCompanion();
        const way = t.closest('[data-way]'); if (way) return setWay(way.dataset.way);
        if (t.closest('[data-room-open]')) {
            const name = ($('room-name').value || '').trim().slice(0, 40);
            prefs.roomName = name; savePrefs();
            return roomAct(() => openRoom(name));
        }
        if (t.closest('[data-room-join]')) {
            const name = ($('room-name').value || '').trim().slice(0, 40);
            prefs.roomName = name; savePrefs();
            return roomAct(() => joinRoom($('room-code').value, name));
        }
        const rc = t.closest('[data-room-copy]');
        if (rc && room) {
            const link = rc.dataset.roomCopy === 'ai' ? `${ROOMS}/r/${room.code}` : `${location.origin}${location.pathname}?room=${room.code}`;
            return copyText(link).then((ok) => { rc.textContent = ok ? 'copied' : 'couldn’t copy'; setTimeout(renderRoomPanel, 1600); });
        }
        if (t.closest('[data-room-turns]') && room && room.key) {
            const may = !(room.state && room.state.room && room.state.room.guestsMayTurn);
            return roomAct(async () => { const j = await RoomHouse.settings({ guestsMayTurn: may }); if (j.state) roomState(j.state); });
        }
        if (t.closest('[data-room-q]') && room) { room.share = !room.share; saveSeat(); renderPrompt(); return renderRoomPanel(); }
        const lv = t.closest('[data-room-leave]');
        if (lv && room) {
            if (!room.key) return leaveRoom('you left the room');
            if (!armed()) { room.armedAt = Date.now(); return renderRoomPanel(); }
            room.armedAt = 0;
            return roomAct(async () => {
                try { await RoomHouse.close(); } catch (e) {
                    if (!e.down) throw e;
                    return leaveRoom('the room couldn’t be reached, so you’ve left it here. It erases itself within a day, or come back to close it');
                }
                roomGone('you closed the room');
            });
        }
        const seat = t.closest('[data-seat]'); if (seat) { setSeat(seat.dataset.seat); return renderSide(); }
        if (t.closest('[data-copy]')) return copyReading();
        const clr = t.closest('[data-clear]');
        if (clr) {   // two taps, no browser dialog
            if (clr.dataset.armed) { house.clear().then(() => { shown = null; setMode('setup'); openHistory(); }); }
            else { clr.dataset.armed = '1'; clr.textContent = 'tap again to clear every reading'; }
            return;
        }
        if (t.closest('[data-now]')) return backToNow();
        const item = t.closest('[data-reading]');
        if (item) {
            close('history');
            house.reading(item.dataset.reading).then((j) => { following = false; show(j.reading, { fresh: true }); })
                .catch((e) => err('Couldn’t open that reading: ' + e.message));
            return;
        }
        const x = t.closest('[data-close]'); if (x) return close(x.dataset.close);
        if (t.id === 'close' || t.closest('#close .wrap') === t) return close('close');
    });
    $('ask-keep').addEventListener('click', () => keepAsk($('ask-text').value));
    $('ask-clear').addEventListener('click', () => keepAsk(''));
    if ($('companion')) {
        $('companion-keep').addEventListener('click', () => keepCompanion($('companion-name').value));
        $('companion-none').addEventListener('click', () => keepCompanion(''));
    }
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Tab' && anyOpen()) { trapTab(e); return; }
        const a = document.activeElement;
        if ($('ask').classList.contains('on')) {
            if (e.key === 'Enter' && !e.shiftKey && a === $('ask-text')) { e.preventDefault(); keepAsk(a.value); }
            if (e.key === 'Escape') close('ask');
            return;
        }
        if ($('companion') && $('companion').classList.contains('on')) {
            if (e.key === 'Enter' && a && a.tagName === 'INPUT') {
                e.preventDefault();
                const b = a.id === 'room-code' ? document.querySelector('[data-room-join]')
                        : a.id === 'room-name' ? document.querySelector('[data-room-open]') : null;
                if (b) b.click();
                else if (a.id === 'companion-name') keepCompanion(a.value);
            }
            if (e.key === 'Escape') close('companion');
            return;
        }
        if (e.key === 'Escape') { closeAll(); return; }
        if ($('close').classList.contains('on')) {
            if (e.key === 'ArrowLeft' && !$('close-prev').disabled) $('close-prev').click();
            if (e.key === 'ArrowRight' && !$('close-next').disabled) $('close-next').click();
            return;
        }
        if (anyOpen()) return;
        const onButton = document.activeElement && document.activeElement.tagName === 'BUTTON';
        if ((e.key === ' ' || e.key === 'Enter') && !onButton) {
            e.preventDefault();
            if (mode === 'setup') deal(); else turnNext();
        }
    });
    let raf = 0;
    const relayout = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(layout); };
    window.addEventListener('resize', relayout);
    window.addEventListener('orientationchange', () => setTimeout(layout, 250));
    document.addEventListener('visibilitychange', () => {
        Sound.visible(!document.hidden);
        if (document.hidden) return;
        if (room && !room.up) roomRefresh();
        poll();
    });
    // the public table: a companion's tab writes to this browser's storage, so listen for it
    if (LOCAL) window.addEventListener('storage', (e) => {
        if (e.key === 'tarot.readings.v1') poll();
        if (e.key === 'tarot.prefs') { try { Object.assign(prefs, JSON.parse(e.newValue || '{}')); } catch (x) { /* fine */ } renderSide(); }
    });

    /* ------------------------------------------------------------ boot */
    (async function boot() {
        try {
            D = await (await fetch('deck.json', { cache: 'no-cache' })).json();
            $('mat').style.backgroundImage = `url(${D.mat})`;
            $('deck').querySelectorAll('i').forEach((i) => { i.style.backgroundImage = `url(${D.back.s})`; });
            $('rotate-img').src = D.back.s;
            layout();
            renderPrompt();
            renderSoundbar();
            if (ROOMS) {
                let was = null;
                try { was = JSON.parse(sessionStorage.getItem('tarot.room') || 'null'); } catch (e) { /* fine */ }
                const asked = normCode(params.get('room'));
                const code = asked || (was && was.code);
                const known = code && ((was && was.code === code) || roomKeys()[code]);
                const name = params.get('name') || (was && was.code === code ? was.name : '');
                const share = !!(was && was.code === code && was.share);   // a reload keeps this room's choice
                if (code && (known || name)) {
                    await joinRoom(code, name, share).catch((e) => { err(e.message); try { sessionStorage.removeItem('tarot.room'); } catch (x) { /* fine */ } });
                } else if (code) {
                    // arrived by a shared link: the dialog asks their name, with the code filled in
                    setMode('setup');
                    openCompanion('room');
                    $('room-code').value = roomShow(code);
                }
                setInterval(() => { if (room && room.up) { try { room.ws.send('ping'); } catch (e) { /* fine */ } } }, 25000);
            }
            if (!room) {
                const cur = (await house.current()).reading;
                if (cur && !cur.complete && cur.id !== dismissed) show(cur, { fresh: true });
                else { if (cur && cur.complete) setAside(cur.id); setMode('setup'); }
            }
        } catch (e) {
            if (D) { layout(); setMode('setup'); }
            err('The table couldn’t reach the house: ' + e.message);
        }
        $('table').classList.remove('hidden-until-ready');
        setInterval(poll, 2500);
        if ('serviceWorker' in navigator && window.isSecureContext) {
            navigator.serviceWorker.register('sw.js').catch(() => { /* works without it, just slower */ });
            if (D) navigator.serviceWorker.ready.then((reg) => {
                const snd = D.sounds || {};
                const keep = [D.mat, D.back.s, D.back.l].concat(...D.cards.map((c) => [c.art.s, c.art.l]),
                    ...['riffle', 'slide', 'flip', 'seal'].map((k) => snd[k] || []), snd.music ? [snd.music.src] : []);
                if (reg.active) reg.active.postMessage({ type: 'prune-art', keep });
            }).catch(() => {});
        }
        // quietly keep the table-size cards close, so turning never waits
        if (D) setTimeout(async () => {
            for (const c of D.cards) {
                if (document.hidden) await wait(4000);
                await fetch(c.art.s).catch(() => {});
            }
        }, 4000);
    })();
})();
