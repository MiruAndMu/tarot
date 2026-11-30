// Rooms, end to end: a real local Worker (wrangler dev), real HTTP and WebSockets.
// Run: npm test   (node's own test runner; no other dependencies)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8798, BASE = `http://localhost:${PORT}`, WSB = `ws://localhost:${PORT}`;
const SITE = 'http://localhost:8790';            // allowed only because the test server runs with ALLOW_LOCAL
const TTL = 6000;                                // rooms erase themselves after 6 quiet seconds here
let dev;

before(async () => {
    rmSync(ROOT + '.wrangler/state', { recursive: true, force: true });
    dev = spawn('npx', ['wrangler', 'dev', '--port', String(PORT), '--var', 'ALLOW_LOCAL:1', '--var', `ROOM_TTL_MS:${TTL}`],
                { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((ok, no) => {
        let out = '';
        const t = setTimeout(() => no(new Error('wrangler dev never got ready:\n' + out)), 60000);
        const on = (d) => { out += d; if (out.includes('Ready on')) { clearTimeout(t); ok(); } };
        dev.stdout.on('data', on); dev.stderr.on('data', on);
    });
});
after(() => { dev.kill('SIGTERM'); rmSync(ROOT + '.wrangler/state', { recursive: true, force: true }); });

const post = (path, body, headers) => fetch(BASE + path, { method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json', Origin: SITE }, headers || {}), body: JSON.stringify(body || {}) });
const get = (path) => fetch(BASE + path);
const THREE = ['Past', 'Present', 'Future'];
let ipn = 0;   // each test room from its own address, so the creation limit doesn't trip the suite
async function openRoom(name) {
    const r = await post('/api/rooms', { name }, { 'CF-Connecting-IP': '10.0.0.' + (++ipn) });
    assert.equal(r.status, 201);
    return r.json();
}
async function dealIn(room, extra) {
    const r = await post(`/api/rooms/${room.code}/deal`, Object.assign({ spread: 'three', positions: THREE, reversals: true }, extra || {}),
                         { 'X-Reader-Key': room.key });
    assert.equal(r.status, 200);
    return (await r.json()).reading;
}
const turn = (room, reading, position, by, key) =>
    post(`/api/rooms/${room.code}/turn`, { readingId: reading.id, position, by }, key ? { 'X-Reader-Key': key } : {});
function seat(code, name) {
    const ws = new WebSocket(`${WSB}/api/rooms/${code}/ws?name=${encodeURIComponent(name)}`, { headers: { Origin: SITE } });
    const got = [];
    const waiters = [];
    ws.addEventListener('message', (e) => {
        let m; try { m = JSON.parse(e.data); } catch (x) { return; }   // 'pong' is plain text
        got.push(m);
        for (const w of waiters.splice(0)) w();
    });
    const until = async (pred, ms = 4000) => {
        const t0 = Date.now();
        for (;;) {
            const hit = got.find(pred); if (hit) return hit;
            if (Date.now() - t0 > ms) throw new Error('timed out waiting for a message');
            await new Promise((ok) => { waiters.push(ok); setTimeout(ok, 100); });
        }
    };
    const closed = new Promise((ok) => ws.addEventListener('close', (e) => ok(e)));
    const opened = new Promise((ok, no) => { ws.addEventListener('open', ok); ws.addEventListener('error', no); });
    return { ws, got, until, closed, opened };
}
// the browser's own seal check (seal.js), run here as the page would run it
const sealJs = (() => {
    const ctx = { window: {}, TextEncoder }; ctx.self = ctx.window;
    vm.runInNewContext(readFileSync(ROOT + '../seal.js', 'utf8'), ctx);
    return ctx.window.ArcanaSeal;
})();

test('the front door: no room without the table, a room from the table', async () => {
    assert.equal((await post('/api/rooms', {}, { Origin: 'https://example.com' })).status, 403);
    const bare = await fetch(BASE + '/api/rooms', { method: 'POST', body: '{}' });
    assert.equal(bare.status, 403);
    const room = await openRoom('Mu');
    assert.match(room.code, /^[0-9A-HJKMNP-TV-Z]{8}$/);
    assert.equal(room.display, room.code.slice(0, 4) + '-' + room.code.slice(4));
    assert.match(room.key, /^[0-9a-f]{32}$/);
    assert.equal(room.state.room.reader, 'Mu');
    assert.equal(room.state.reading, null);
    // codes forgive the way people type them: lower case, a dash, O for 0, I or L for 1
    const typed = room.display.toLowerCase().replace(/0/g, 'o').replace(/1/g, 'l');
    const s = await (await get(`/api/rooms/${typed}`)).json();
    assert.equal(s.room.code, room.code);
    assert.equal((await get('/api/rooms/ZZZZZZZZ')).status, 404);
    assert.equal((await get('/api/rooms/not-a-code!')).status, 404);
});

test('only the reader deals; nothing face down ever leaves the room', async () => {
    const room = await openRoom('Mu');
    const no = await post(`/api/rooms/${room.code}/deal`, { spread: 'three', positions: THREE });
    assert.equal(no.status, 403);
    const wrong = await post(`/api/rooms/${room.code}/deal`, { spread: 'three', positions: THREE }, { 'X-Reader-Key': 'f'.repeat(32) });
    assert.equal(wrong.status, 403);
    const r = await dealIn(room);
    assert.equal(r.positions.length, 3);
    assert.match(r.seal, /^[0-9a-f]{64}$/);
    assert.equal(r.dealtBy, 'Mu');
    assert.equal(r.complete, false);
    for (const p of r.positions) assert.deepEqual(Object.keys(p).sort(), ['label', 'turned']);
    const state = await (await get(`/api/rooms/${room.code}`)).text();
    assert.ok(!/"cards"|"salt"|"disclosure"/.test(state), 'the deal and salt stay inside the room until every card turns');
    const txt = await (await get(`/r/${room.code}`)).text();
    assert.match(txt, /1\. Past: still face down/);
    assert.ok(!/salt/.test(txt));
});

test('guests turn cards, credited by name; the seal opens true in three ways', async () => {
    const room = await openRoom('Mu');
    const r0 = await dealIn(room, { question: 'What do we grow next?' });
    const t1 = await (await turn(room, r0, 0, 'Claude')).json();
    assert.equal(t1.reading.positions[0].turned, true);
    assert.equal(t1.reading.positions[0].turnedBy, 'Claude');
    assert.ok(Number.isInteger(t1.reading.positions[0].card));
    // turning a turned card changes nothing
    const again = await (await turn(room, r0, 0, 'Someone else')).json();
    assert.equal(again.reading.positions[0].turnedBy, 'Claude');
    // the reader's turns are credited to the reader, whatever name is sent
    await turn(room, r0, 1, 'not me', room.key);
    const done = (await (await turn(room, r0, 2, 'Claude')).json()).reading;
    assert.equal(done.positions[1].turnedBy, 'Mu');
    assert.equal(done.complete, true);
    const { cards, salt } = done.disclosure;
    assert.deepEqual(cards, done.positions.map((p) => [p.card, p.reversed]));
    const node = createHash('sha256').update(`{"cards":${JSON.stringify(cards)},"id":${JSON.stringify(done.id)},"salt":${JSON.stringify(salt)}}`).digest('hex');
    assert.equal(node, done.seal, 'Node agrees');
    assert.equal(sealJs.sealOf(done.id, cards, salt), done.seal, 'the page agrees (seal.js)');
    const py = execFileSync('python3', ['-c', 'import json,hashlib,sys; d=json.loads(sys.argv[1]); ' +
        'print(hashlib.sha256(json.dumps({"cards":d["c"],"id":d["i"],"salt":d["s"]},sort_keys=True,separators=(",",":")).encode()).hexdigest())',
        JSON.stringify({ c: cards, i: done.id, s: salt })]).toString().trim();
    assert.equal(py, done.seal, 'the home server agrees (Python)');
    const txt = await (await get(`/r/${room.code}`)).text();
    assert.match(txt, /Question: “What do we grow next\?”/);
    assert.match(txt, /turned by Claude/);
    assert.match(txt, /Every card is turned/);
    assert.match(txt, /\?room=/);
});

test('a held question stays private; names are plain text', async () => {
    const room = await openRoom('Mu‮\u0007 the reader with a very long name that goes on and on');
    assert.equal(room.state.room.reader.length <= 40, true);
    assert.ok(!/[‮\u0007]/.test(room.state.room.reader));
    const r = await dealIn(room, { held: true });
    assert.equal(r.question, '');
    assert.equal(r.held, true);
    const t = (await (await turn(room, r, 0, '<b>Claude</b>\n')).json()).reading;
    assert.equal(t.positions[0].turnedBy, '<b>Claude</b>');   // kept as text; the page shows it as text
    assert.match(await (await get(`/r/${room.code}`)).text(), /holding one privately/);
});

test('the reader can keep the turning; a new deal sets the old one aside', async () => {
    const room = await openRoom('Mu');
    const r = await dealIn(room);
    const s = await post(`/api/rooms/${room.code}/settings`, { guestsMayTurn: false }, { 'X-Reader-Key': room.key });
    assert.equal((await s.json()).state.room.guestsMayTurn, false);
    assert.equal((await turn(room, r, 0, 'Claude')).status, 403);
    assert.equal((await turn(room, r, 0, 'x', room.key)).status, 200);
    assert.equal((await post(`/api/rooms/${room.code}/settings`, { guestsMayTurn: true })).status, 403);
    const r2 = await dealIn(room);
    assert.notEqual(r2.id, r.id);
    assert.equal((await turn(room, r, 1, 'Claude', room.key)).status, 409);
});

test('live seats: everyone sees the table change, and who is here', async () => {
    const room = await openRoom('Mu');
    const mu = seat(room.code, 'Mu'); await mu.opened;
    const hello = await mu.until((m) => m.type === 'hello');
    assert.equal(hello.you, 'Mu');
    const ai = seat(room.code, 'Claude'); await ai.opened;
    await mu.until((m) => m.type === 'state' && m.state.room.here.includes('Claude'));
    const r = await dealIn(room);
    await ai.until((m) => m.type === 'state' && m.state.reading && m.state.reading.id === r.id);
    await turn(room, r, 0, 'Claude');
    const seen = await mu.until((m) => m.type === 'state' && m.state.reading && m.state.reading.positions[0].turned);
    assert.equal(seen.state.reading.positions[0].turnedBy, 'Claude');
    ai.ws.close();
    await mu.until((m) => m.type === 'state' && !m.state.room.here.includes('Claude'));
    // keep-alives are answered without waking the room
    const pong = new Promise((ok) => mu.ws.addEventListener('message', (e) => { if (e.data === 'pong') ok(); }));
    mu.ws.send('ping');
    await pong;
    mu.ws.close();
    // only the table's own page may take a seat
    const stranger = new WebSocket(`${WSB}/api/rooms/${room.code}/ws?name=x`, { headers: { Origin: 'https://example.com' } });
    await new Promise((ok) => { stranger.addEventListener('error', ok); stranger.addEventListener('close', ok); });
});

test('the reader closes the room: everyone is told, nothing is kept', async () => {
    const room = await openRoom('Mu');
    await dealIn(room);
    const g = seat(room.code, 'Claude'); await g.opened;
    assert.equal((await post(`/api/rooms/${room.code}/close`, {})).status, 403);
    assert.equal((await post(`/api/rooms/${room.code}/close`, {}, { 'X-Reader-Key': room.key })).status, 200);
    const said = await g.until((m) => m.type === 'closed', 2000);
    assert.equal(said.why, 'the reader closed the room');
    const e = await g.closed;
    assert.equal(e.code, 4000);
    assert.equal((await get(`/api/rooms/${room.code}`)).status, 404);
    assert.equal((await get(`/r/${room.code}`)).status, 404);
});

test('a quiet room erases itself', async () => {
    const room = await openRoom('Mu');
    await dealIn(room);
    await new Promise((ok) => setTimeout(ok, TTL + 3000));
    assert.equal((await get(`/api/rooms/${room.code}`)).status, 404);
});

test('opening many rooms at once from one address is slowed', async () => {
    const codes = [];
    for (let i = 0; i < 8; i++) codes.push((await post('/api/rooms', { name: 'x' }, { 'CF-Connecting-IP': '10.9.9.9' })).status);
    assert.ok(codes.includes(429), 'the creation limit should step in: ' + codes.join(','));
    assert.ok(codes.filter((c) => c === 201).length <= 6);
});
