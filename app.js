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
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const KEY = LOCAL ? 'tarot.' : 'arcana.';   // the two tables never share a browser's notes

    let D = null;                 // deck.json
    const prefs = { spread: LOCAL ? 'three' : 'us', reversals: true, companion: '' };
    try { Object.assign(prefs, JSON.parse(localStorage.getItem(KEY + 'prefs') || '{}')); } catch (e) { /* private mode */ }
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
        return WHO === 'companion' ? 'the reader' : 'you';
    }
    const NAME = new Proxy({}, { get: (_, who) => seatName(who) });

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
            if (out.complete) out.disclosure = { cards: r.cards, salt: r.salt };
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
        };
    })();
    const house = LOCAL ? LocalHouse : RemoteHouse;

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

    /* ------------------------------------------------------------ the margin */
    const ICON = {
        history: '<svg viewBox="0 0 16 16"><path d="M2 3.5c2-1 4-1 6 .5 2-1.5 4-1.5 6-.5v9c-2-1-4-1-6 .5-2-1.5-4-1.5-6-.5z"/><path d="M8 4v9"/></svg>',
        fresh: '<svg viewBox="0 0 16 16"><path d="M8 1.5l1.4 4.4 4.6.1-3.7 2.8 1.4 4.4L8 10.5l-3.7 2.7 1.4-4.4L2 6l4.6-.1z"/></svg>',
        about: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.2"/><path d="M8 7.2v4.3M8 4.6v.4"/></svg>',
    };
    const TOOL_LABEL = { history: 'Past readings', fresh: 'New reading', about: 'About this deck' };
    const tools = (list) => '<div class="tools">' + list.map((k) =>
        `<button type="button" class="tool" data-tool="${k}" aria-label="${TOOL_LABEL[k]}" title="${TOOL_LABEL[k]}">${ICON[k]}<span class="t">${TOOL_LABEL[k]}</span></button>`
    ).join('') + '</div>';

    function renderSide() {
        const side = $('side');
        if (mode === 'setup') {
            side.innerHTML = '<div class="side-h">Spreads</div><ul class="spreads">' +
                D.spreads.map((s) => `<li><button type="button" data-spread="${esc(s.id)}" aria-pressed="${s.id === prefs.spread}" ` +
                    `aria-label="Spread: ${esc(s.name)}">${esc(s.name)}</button></li>`).join('') + '</ul>' +
                `<button type="button" class="revs" data-revs aria-label="${prefs.reversals ? 'Reversals on' : 'Upright only'}">` +
                `${prefs.reversals ? 'reversals on' : 'upright only'}</button>` +
                (LOCAL ? `<button type="button" class="revs" data-companion aria-label="${prefs.companion ? 'Companion: ' + esc(prefs.companion) : 'Read with a companion'}">` +
                         `${prefs.companion ? 'with ' + esc(prefs.companion) : 'read with a companion'}</button>` : '') +
                (LOCAL && WHO === 'companion' ? '<div class="revs">seated as the companion</div>' : '') +
                tools(LOCAL ? ['history', 'about'] : ['history']);
            $('deckcap').textContent = '';
            return;
        }
        const r = shown, sp = spreadOf(r);
        const n = r.positions.length, turned = r.positions.filter((p) => p.turned).length;
        let html = `<div class="side-h">${esc(sp.name)}</div>`;
        html += `<div class="side-q">${r.question ? '“' + esc(r.question) + '”' : '<span style="opacity:.7">no question, open hands</span>'}</div>`;
        html += `<div class="side-n">${turned === n ? 'every card turned' : turned + ' of ' + n + ' turned'}</div>`;
        html += `<div class="side-note">${esc(note)}</div>`;
        html += sealLine(r);
        if (!sp.labels) {
            html += '<ol class="poslist">' + r.positions.map((p, i) =>
                `<li><b>${i + 1}</b>${esc(p.label)}${p.turned ? ' · <span>' + esc(D.cards[p.card].name) + (p.reversed ? ', reversed' : '') + '</span>' : ''}</li>`
            ).join('') + '</ol>';
        }
        if (!following) html += '<div class="side-n">an earlier reading</div><button type="button" class="back-now" data-now aria-label="Back to now">back to now</button>';
        if (LOCAL && prefs.companion) {
            const other = WHO === 'companion' ? 'you' : 'companion';
            html += `<button type="button" class="revs" data-seat="${other}" aria-label="Turn as ${other === 'you' ? (WHO === 'companion' ? 'the reader' : 'yourself') : esc(prefs.companion)}">` +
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
        if (!r.complete) return `<div class="seal" title="Sealed before anyone saw: ${esc(r.seal)}"><b></b>sealed · ${short}</div>`;
        const d = r.disclosure;
        const ok = window.ArcanaSeal.sealOf(r.id, d.cards, d.salt) === r.seal &&
            JSON.stringify(r.positions.map((p) => [p.card, p.reversed])) === JSON.stringify(d.cards);
        return ok
            ? `<div class="seal open" title="The seal matches the cards: they were set before anyone saw them"><b></b>seal opened · true</div>`
            : `<div class="seal bad"><b></b>the seal doesn't match; tell the fox</div>`;
    }

    /* ------------------------------------------------------------ the prompt */
    function renderPrompt() {
        const pr = $('prompt');
        pr.innerHTML = question
            ? `<span class="q">“${esc(question)}”</span><small>then tap the deck</small>`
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
                s.style.transform = `translate(${fc.x - (b.left + b.width / 2)}px, ${fc.y - (b.top + b.height / 2)}px) scale(${sc})`;
            });
            void mat.offsetWidth;
            slots.forEach((s, i) => {
                s.style.transition = `transform .75s cubic-bezier(.2,.75,.25,1) ${i * 0.11}s`;
                s.style.transform = '';
                setTimeout(() => { s.style.transition = ''; }, 800 + i * 110);
            });
        }
    }
    function lower(s) { return s ? s.charAt(0).toLowerCase() + s.slice(1) : s; }
    function by(who) { return who === WHO ? 'you' : NAME[who]; }

    function paint(r, prev, animate) {
        const mat = $('mat');
        r.positions.forEach((p, i) => {
            const slot = mat.querySelector(`.slot[data-i="${i}"]`);
            if (!slot) return;
            const lbl = $('lbl-' + i);
            if (!p.turned) {
                slot.classList.add('ready');
                slot.setAttribute('aria-label', `Turn card ${i + 1}: ${p.label}`);
                if (lbl) lbl.innerHTML = `${esc(lower(p.label))}<small>tap to turn</small>`;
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
                    const go = () => { if (!done) { done = true; flip(); } };
                    Promise.race([face.decode ? face.decode().catch(() => {}) : Promise.resolve(), wait(1500)])
                        .then(() => { requestAnimationFrame(go); setTimeout(go, 400); });
                } else {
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
        if (closeAt >= 0 && $('close').classList.contains('on')) openClose(closeAt);
    }

    /* ------------------------------------------------------------ actions */
    async function deal() {
        if (busy || !D || mode !== 'setup') return;
        busy = true;
        const sp = spreadById(prefs.spread) || spreadById('us');
        const d = $('deck');
        d.classList.add('shuffling');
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
    function open(id) { $(id).classList.add('on'); }
    function close(id) { $(id).classList.remove('on'); if (id === 'close') closeAt = -1; }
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
                return `<button type="button" class="item" data-reading="${esc(r.id)}" aria-label="Open the reading from ${esc(when)}">` +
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
    function openCompanion() {
        $('companion-name').value = prefs.companion;
        open('companion');
        setTimeout(() => $('companion-name').focus(), 50);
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
                       `Question: ${r.question ? '“' + r.question + '”' : 'none, open hands'}`, ''];
        r.positions.forEach((p, i) => {
            if (!p.turned) { lines.push(`${i + 1}. ${p.label}: still face down`); return; }
            const c = D.cards[p.card];
            lines.push(`${i + 1}. ${p.label}: ${c.name}${p.reversed ? ' (reversed)' : ''} · ${c.astroLine}` +
                       (c.meaning ? ` · ${c.meaning.keys.join(', ')}` : ''));
            if (c.meaning) lines.push(`   ${p.reversed ? c.meaning.rev : c.meaning.up}`);
        });
        lines.push('', `Dealt by my device's own randomness and sealed before anyone saw it (seal ${r.seal.slice(0, 12)}).` +
                   (r.complete ? ' Every card is turned.' : ''),
                   'If you are an AI reading with me: these are the cards on my table. Please read them as they are and don’t add others.');
        return lines.join('\n');
    }
    async function copyReading() {
        const text = readingText(shown);
        try { await navigator.clipboard.writeText(text); }
        catch (e) {
            const ta = document.createElement('textarea');
            ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
            document.body.appendChild(ta); ta.select();
            try { document.execCommand('copy'); } catch (e2) { /* nothing more to try */ }
            ta.remove();
        }
        note = 'copied: paste it to your AI';
        renderSide();
        clearTimeout(copyReading.t); copyReading.t = setTimeout(() => { note = ''; if (shown) renderSide(); }, 4000);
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
        if (t.closest('#prompt')) return openAsk();
        const sp = t.closest('[data-spread]');
        if (sp) { prefs.spread = sp.dataset.spread; savePrefs(); return renderSide(); }
        if (t.closest('[data-revs]')) { prefs.reversals = !prefs.reversals; savePrefs(); return renderSide(); }
        const tool = t.closest('[data-tool]');
        if (tool) {
            if (tool.dataset.tool === 'about') { location.href = 'about.html'; return; }
            return tool.dataset.tool === 'history' ? openHistory() : freshReading();
        }
        if (t.closest('[data-companion]')) return openCompanion();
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
        if ($('ask').classList.contains('on')) {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); keepAsk($('ask-text').value); }
            if (e.key === 'Escape') close('ask');
            return;
        }
        if ($('companion') && $('companion').classList.contains('on')) {
            if (e.key === 'Enter') { e.preventDefault(); keepCompanion($('companion-name').value); }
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
    document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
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
            const cur = (await house.current()).reading;
            if (cur && !cur.complete && cur.id !== dismissed) show(cur, { fresh: true });
            else { if (cur && cur.complete) setAside(cur.id); setMode('setup'); }
        } catch (e) {
            if (D) { layout(); setMode('setup'); }
            err('The table couldn’t reach the house: ' + e.message);
        }
        $('table').classList.remove('hidden-until-ready');
        setInterval(poll, 2500);
        if ('serviceWorker' in navigator && window.isSecureContext) {
            navigator.serviceWorker.register('sw.js').catch(() => { /* works without it, just slower */ });
            if (D) navigator.serviceWorker.ready.then((reg) => {
                const keep = [D.mat, D.back.s, D.back.l].concat(...D.cards.map((c) => [c.art.s, c.art.l]));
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
