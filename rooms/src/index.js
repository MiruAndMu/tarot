/* Cow & Fox Tarot · rooms (MIT)
 *
 * A room is a reading table on the internet, found by a short code, so people on
 * different devices (and their AIs) can read together. The room is the dealer,
 * like the makers' own home table: nobody draws. It shuffles all 78 with
 * crypto.getRandomValues (rejection-sampled), seals the deal with SHA-256 before
 * anyone sees it, and shows each card only once someone turns it. When every card
 * is turned it discloses the deal and salt, and every browser checks the seal itself.
 *
 * One Durable Object per room. It keeps the reader's key (hashed), the current
 * reading, and who is here; nothing else. Rooms erase themselves a day after the
 * last activity, or when the reader closes them. No chat, no accounts, no logs.
 */
import { DurableObject } from 'cloudflare:workers';
import deck from '../../deck.json';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';   // Crockford base32: no I, L, O, U
const CODE_LEN = 8;                                    // 40 bits
const DAY = 24 * 60 * 60 * 1000;
const LIMIT = { people: 8, readings: 40, name: 40, question: 500, positions: 10, label: 40, spread: 24 };
const SITE = 'https://miruandmu.github.io/tarot/';

/* ------------------------------------------------------------ small helpers */
export function newCode() {
    const b = crypto.getRandomValues(new Uint8Array(CODE_LEN));
    return Array.from(b, (x) => ALPHABET[x & 31]).join('');   // 256 is a multiple of 32: no bias
}
export function normCode(s) {
    const c = String(s || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
    return c.length === CODE_LEN && [...c].every((ch) => ALPHABET.includes(ch)) ? c : null;
}
export const showCode = (c) => c.slice(0, 4) + '-' + c.slice(4);

// plain text only: no control characters, no direction overrides, trimmed and capped
export function clean(v, max) {
    return String(v == null ? '' : v)
        .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, ' ')
        .replace(/\s+/g, ' ').trim().slice(0, max);
}
function rnd(n) {
    const lim = Math.floor(0x100000000 / n) * n, a = new Uint32Array(1);
    do { crypto.getRandomValues(a); } while (a[0] >= lim);
    return a[0] % n;
}
const hex = (buf) => Array.from(new Uint8Array(buf), (x) => x.toString(16).padStart(2, '0')).join('');
export async function sha256Hex(text) { return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))); }
// the same bytes the browser (seal.js) and the home server (Python json.dumps, sorted keys) hash
export function sealText(id, cards, salt) {
    return '{"cards":' + JSON.stringify(cards) + ',"id":' + JSON.stringify(id) + ',"salt":' + JSON.stringify(salt) + '}';
}
function sameHash(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    const e = new TextEncoder();
    return crypto.subtle.timingSafeEqual(e.encode(a), e.encode(b));
}
const iso = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');

function originOk(origin, env) {
    if (!origin) return false;
    if (String(env.SITE_ORIGINS || '').split(',').map((s) => s.trim()).includes(origin)) return true;
    return env.ALLOW_LOCAL === '1' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}
function json(body, status, headers) {
    return new Response(JSON.stringify(body), { status: status || 200,
        headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers || {}) });
}
function text(body, status, headers) {
    return new Response(body, { status: status || 200,
        headers: Object.assign({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
                                 'X-Robots-Tag': 'noindex, nofollow', 'Access-Control-Allow-Origin': '*' }, headers || {}) });
}
async function body(req) {
    const t = await req.text();
    if (t.length > 8192) throw new Error('too much');
    try { return JSON.parse(t || '{}'); } catch (e) { throw new Error('not JSON'); }
}

/* ------------------------------------------------------------ the front door */
export default {
    async fetch(req, env) {
        const url = new URL(req.url);
        const origin = req.headers.get('Origin');
        const fromSite = originOk(origin, env);
        const cors = fromSite ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' } : {};

        if (req.method === 'OPTIONS') {
            if (!fromSite) return new Response(null, { status: 403 });
            return new Response(null, { status: 204, headers: Object.assign({
                'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type, X-Reader-Key',
                'Access-Control-Max-Age': '86400' }, cors) });
        }
        const ip = req.headers.get('CF-Connecting-IP') || 'local';
        if (env.REQ_LIMIT) {
            const { success } = await env.REQ_LIMIT.limit({ key: ip });
            if (!success) return json({ error: 'a little too fast; wait a moment' }, 429, cors);
        }

        const path = url.pathname;
        if (path === '/' && req.method === 'GET') {
            return text('Cow & Fox Tarot · rooms\nThe table: ' + SITE + '\nA room\'s reading, for an AI: /r/<code>\n');
        }

        // a room's reading as plain text, for any AI that can read a web page
        let m = path.match(/^\/r\/([^/]+)$/);
        if (m && req.method === 'GET') {
            const code = normCode(m[1].replace(/\.txt$/i, ''));
            const t = code ? await room(env, code).text() : null;
            return t ? text(t) : text('No open room has that code. Rooms close a day after the last turn, or when the reader closes them.\n', 404);
        }

        if (path === '/api/rooms' && req.method === 'POST') {
            if (!fromSite) return json({ error: 'rooms open from the table itself' }, 403);
            if (env.CREATE_LIMIT) {
                const { success } = await env.CREATE_LIMIT.limit({ key: ip });
                if (!success) return json({ error: 'too many rooms at once; wait a minute' }, 429, cors);
            }
            let b; try { b = await body(req); } catch (e) { return json({ error: e.message }, 400, cors); }
            const key = hex(crypto.getRandomValues(new Uint8Array(16)).buffer);
            const keyHash = await sha256Hex(key);
            for (let i = 0; i < 6; i++) {
                const code = newCode();
                const r = await room(env, code).create({ code, keyHash, reader: clean(b.name, LIMIT.name) || 'the reader', now: Date.now() });
                if (r.ok) return json({ code, display: showCode(code), key, state: r.state }, 201, cors);
            }
            return json({ error: 'couldn’t find a free code; try again' }, 503, cors);
        }

        m = path.match(/^\/api\/rooms\/([^/]+)(\/[a-z]+)?$/);
        if (!m) return json({ error: 'nothing here' }, 404, cors);
        const code = normCode(m[1]);
        if (!code) return json({ error: 'that isn’t a room code' }, 404, Object.assign({ 'Access-Control-Allow-Origin': '*' }, cors));
        const action = m[2] || '';
        const stub = room(env, code);

        if (action === '' && req.method === 'GET') {
            const s = await stub.state();
            return s ? json(s, 200, Object.assign({ 'Access-Control-Allow-Origin': '*' }, cors))
                     : json({ error: 'no open room has that code' }, 404, Object.assign({ 'Access-Control-Allow-Origin': '*' }, cors));
        }
        if (action === '/ws') {
            if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'expected a websocket' }, 426);
            if (!fromSite) return new Response('rooms open from the table itself', { status: 403 });
            return stub.fetch(req);
        }
        if (req.method !== 'POST') return json({ error: 'nothing here' }, 405, cors);
        if (!fromSite) return json({ error: 'cards are turned from the table itself' }, 403);
        let b; try { b = await body(req); } catch (e) { return json({ error: e.message }, 400, cors); }
        const k = req.headers.get('X-Reader-Key');
        const keyHash = k ? await sha256Hex(k) : '';
        let r;
        if (action === '/deal') r = await stub.deal(keyHash, b, Date.now());
        else if (action === '/turn') r = await stub.turn(keyHash, b, Date.now());
        else if (action === '/settings') r = await stub.settings(keyHash, b, Date.now());
        else if (action === '/close') r = await stub.close(keyHash);
        else return json({ error: 'nothing here' }, 404, cors);
        return json(r.error ? { error: r.error } : r, r.status || 200, cors);
    },
};
const room = (env, code) => env.ROOMS.get(env.ROOMS.idFromName(code));

/* ------------------------------------------------------------ the room */
export class Room extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        // keep-alives answered without waking the room
        ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
        this.ttl = Number(env.ROOM_TTL_MS) || DAY;   // a day; tests shorten it to watch a room erase itself
    }

    async meta() { return (await this.ctx.storage.get('meta')) || null; }
    async touch(meta, now) { meta.active = now; await this.ctx.storage.put('meta', meta); }
    here() {
        const names = [];
        for (const ws of this.ctx.getWebSockets()) {
            if (ws.readyState !== 1) continue;   // only the open seats
            const a = ws.deserializeAttachment() || {};
            if (a.name && !names.includes(a.name)) names.push(a.name);
        }
        return names;
    }
    view(r) {
        if (!r) return null;
        const positions = r.positions.map((label, i) => {
            const t = r.turns[i];
            const p = { label, turned: !!t };
            if (t) Object.assign(p, { card: r.cards[i][0], reversed: r.cards[i][1], turnedBy: t.by, turnedAt: t.at });
            return p;
        });
        const out = { id: r.id, createdAt: r.createdAt, spread: r.spread, question: r.question, held: !!r.held,
                      reversals: r.reversals, dealtBy: r.dealtBy, seal: r.seal, positions, complete: r.turns.every(Boolean) };
        if (out.complete) out.disclosure = { cards: r.cards, salt: r.salt };   // the seal opens for everyone
        return out;
    }
    async snapshot(meta) {
        meta = meta || await this.meta();
        if (!meta) return null;
        return { room: { code: meta.code, display: showCode(meta.code), reader: meta.reader, guestsMayTurn: meta.guestsMayTurn,
                         here: this.here(), closesAt: iso(meta.active + this.ttl) },
                 reading: this.view(await this.ctx.storage.get('cur')) };
    }
    async broadcast(meta) {
        const msg = JSON.stringify({ type: 'state', state: await this.snapshot(meta) });
        for (const ws of this.ctx.getWebSockets()) { try { ws.send(msg); } catch (e) { /* it's leaving */ } }
    }

    async create({ code, keyHash, reader, now }) {
        if (await this.meta()) return { ok: false };
        const meta = { code, keyHash, reader, guestsMayTurn: true, created: now, active: now, dealt: 0 };
        await this.ctx.storage.put('meta', meta);
        await this.ctx.storage.setAlarm(now + this.ttl);
        return { ok: true, state: await this.snapshot(meta) };
    }
    async state() { return this.snapshot(); }

    async deal(keyHash, b, now) {
        const meta = await this.meta();
        if (!meta) return { error: 'this room has closed', status: 404 };
        if (!sameHash(keyHash, meta.keyHash)) return { error: 'only the reader deals', status: 403 };
        if (meta.dealt >= LIMIT.readings) return { error: 'this room has dealt enough for one sitting; open a fresh room', status: 409 };
        const positions = Array.isArray(b.positions) ? b.positions.slice(0, LIMIT.positions).map((p) => clean(p, LIMIT.label) || '·') : [];
        if (!positions.length || positions.length !== (b.positions || []).length) return { error: 'that spread has too many cards', status: 400 };
        const order = Array.from({ length: 78 }, (_, i) => i);
        for (let i = 77; i > 0; i--) { const j = rnd(i + 1); [order[i], order[j]] = [order[j], order[i]]; }
        const reversals = !!b.reversals;
        const cards = positions.map((_, i) => [order[i], !!(reversals && rnd(2) === 1)]);
        const id = 'room-' + meta.code.slice(0, 4).toLowerCase() + '-' + now.toString(36) + '-' + rnd(46656).toString(36).padStart(3, '0');
        const salt = hex(crypto.getRandomValues(new Uint8Array(16)).buffer);
        const r = { id, createdAt: iso(now), spread: clean(b.spread, LIMIT.spread) || 'custom', positions, cards, salt,
                    seal: await sha256Hex(sealText(id, cards, salt)), turns: positions.map(() => null), reversals,
                    question: clean(b.question, LIMIT.question), held: !!b.held && !clean(b.question, LIMIT.question),
                    dealtBy: meta.reader };
        await this.ctx.storage.put('cur', r);
        meta.dealt += 1;
        await this.touch(meta, now);
        await this.broadcast(meta);
        return { reading: this.view(r) };
    }

    async turn(keyHash, b, now) {
        const meta = await this.meta();
        if (!meta) return { error: 'this room has closed', status: 404 };
        const isReader = sameHash(keyHash, meta.keyHash);
        if (!meta.guestsMayTurn && !isReader) return { error: 'the reader is turning the cards in this room', status: 403 };
        const r = await this.ctx.storage.get('cur');
        if (!r || r.id !== b.readingId) return { error: 'that reading has been set aside', status: 409 };
        const i = b.position;
        if (!Number.isInteger(i) || i < 0 || i >= r.positions.length) return { error: 'no card there', status: 400 };
        if (!r.turns[i]) {
            const by = isReader ? meta.reader : (clean(b.by, LIMIT.name) || 'a guest');
            r.turns[i] = { by, at: iso(now) };
            await this.ctx.storage.put('cur', r);
            await this.touch(meta, now);
            await this.broadcast(meta);
        }
        return { reading: this.view(r) };
    }

    async settings(keyHash, b, now) {
        const meta = await this.meta();
        if (!meta) return { error: 'this room has closed', status: 404 };
        if (!sameHash(keyHash, meta.keyHash)) return { error: 'only the reader changes the room', status: 403 };
        if (typeof b.guestsMayTurn === 'boolean') meta.guestsMayTurn = b.guestsMayTurn;
        await this.touch(meta, now);
        await this.broadcast(meta);
        return { state: await this.snapshot(meta) };
    }

    async close(keyHash) {
        const meta = await this.meta();
        if (!meta) return { ok: true };
        if (!sameHash(keyHash, meta.keyHash)) return { error: 'only the reader closes the room', status: 403 };
        await this.erase('the reader closed the room');
        return { ok: true };
    }
    async erase(why) {
        const bye = JSON.stringify({ type: 'closed', why });   // said first, so pages react at once
        for (const ws of this.ctx.getWebSockets()) { try { ws.send(bye); ws.close(4000, why); } catch (e) { /* gone already */ } }
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
    }
    async alarm() {
        const meta = await this.meta();
        if (!meta) return;
        if (Date.now() - meta.active >= this.ttl) await this.erase('the room closed after a quiet day');
        else await this.ctx.storage.setAlarm(meta.active + this.ttl);
    }

    // a live seat at the table: the room pushes the table to everyone whenever it changes
    async fetch(req) {
        const meta = await this.meta();
        if (!meta) return new Response('no open room has that code', { status: 404 });
        if (this.ctx.getWebSockets().length >= LIMIT.people * 2) return new Response('the room is full', { status: 409 });
        const name = clean(new URL(req.url).searchParams.get('name'), LIMIT.name) || 'a guest';
        if (!this.here().includes(name) && this.here().length >= LIMIT.people) return new Response('the room is full', { status: 409 });
        const pair = new WebSocketPair();
        this.ctx.acceptWebSocket(pair[1]);
        pair[1].serializeAttachment({ name });
        await this.touch(meta, Date.now());
        pair[1].send(JSON.stringify({ type: 'hello', you: name, state: await this.snapshot(meta) }));
        await this.broadcast(meta);
        return new Response(null, { status: 101, webSocket: pair[0] });
    }
    async webSocketMessage(ws, msg) {
        // the table only listens for keep-alives (answered above); everything else goes over HTTP
        if (typeof msg !== 'string' || msg.length > 64) ws.close(1009, 'too much');
    }
    async webSocketClose(ws) {
        try { ws.close(1000, 'bye'); } catch (e) { /* closed */ }
        const meta = await this.meta();
        if (meta) await this.broadcast(meta);
    }
    async webSocketError() {
        const meta = await this.meta();
        if (meta) await this.broadcast(meta);
    }

    // the reading as words, for an AI that can only read pages
    async text() {
        const meta = await this.meta();
        if (!meta) return null;
        const r = this.view(await this.ctx.storage.get('cur'));
        const here = this.here();
        const L = [`Cow & Fox Tarot · room ${showCode(meta.code)}`,
                   `Reader: ${meta.reader}` + (here.length ? ` · at the table now: ${here.join(', ')}` : ''), ''];
        if (!r) {
            L.push('No cards dealt yet. When the reader deals, the cards appear here as they are turned.');
        } else {
            const sp = (deck.spreads || []).find((s) => s.id === r.spread);
            L.push(`Spread: ${sp ? sp.name : r.spread} (${r.positions.length} card${r.positions.length > 1 ? 's' : ''}), dealt ${r.createdAt}`);
            L.push(`Question: ${r.question ? '“' + r.question + '”' : r.held ? 'the reader is holding one privately' : 'none, open hands'}`, '');
            r.positions.forEach((p, i) => {
                if (!p.turned) { L.push(`${i + 1}. ${p.label}: still face down`); return; }
                const c = deck.cards[p.card];
                L.push(`${i + 1}. ${p.label}: ${c.name}${p.reversed ? ' (reversed)' : ''} · ${c.astroLine}` +
                       (c.meaning ? ` · ${c.meaning.keys.join(', ')}` : '') + ` · turned by ${p.turnedBy}`);
                if (c.meaning) L.push(`   ${p.reversed ? c.meaning.rev : c.meaning.up}`);
            });
            L.push('', `Dealt by the room's own randomness and sealed before anyone saw it (seal ${r.seal}).`);
            if (r.complete) L.push(`Every card is turned. The seal opens with the deal ${JSON.stringify(r.disclosure.cards)} and salt ${r.disclosure.salt}: SHA-256 of {"cards":<deal>,"id":"${r.id}","salt":"<salt>"} with no spaces.`);
        }
        L.push('', 'For an AI reading along: these are the only cards on this table. Read them as they are; don’t add or swap any.',
               'Fetch this page again to see new turns. To sit at the table and turn cards yourself (if you can use a browser), open',
               `${SITE}?room=${meta.code}&name=<your name>`,
               'and turn only the cards the person invites you to. More about reading this deck: ' + SITE + 'llms.txt');
        return L.join('\n') + '\n';
    }
}
