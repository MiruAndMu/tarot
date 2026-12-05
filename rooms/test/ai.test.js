// The AI door, end to end: a reading for an AI alone, over plain GET links.
// Its own local Worker and its own storage, so it never touches the room tests' state.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8797, BASE = `http://localhost:${PORT}`;
const STATE = mkdtempSync(join(tmpdir(), 'tarot-ai-test-'));
const AGENT = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot';
const CLAUDE = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)';
let dev, ipn = 0;

before(async () => {
    dev = spawn('npx', ['wrangler', 'dev', '--port', String(PORT), '--persist-to', STATE], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((ok, no) => {
        let out = '';
        const t = setTimeout(() => no(new Error('wrangler dev never got ready:\n' + out)), 60000);
        const on = (d) => { out += d; if (out.includes('Ready on')) { clearTimeout(t); ok(); } };
        dev.stdout.on('data', on); dev.stderr.on('data', on);
    });
});
after(async () => {
    dev.kill('SIGTERM');
    await new Promise((ok) => { dev.on('exit', ok); setTimeout(ok, 5000); });
    rmSync(STATE, { recursive: true, force: true });
});

// each test reads from its own address, so the deal limit only trips where a test means it to
const get = (path, ua, ip, method) => fetch(BASE + path, { method: method || 'GET',
    headers: { 'User-Agent': ua || AGENT, 'CF-Connecting-IP': ip || '10.1.0.' + (++ipn) } });
const txt = async (path, ua, ip) => { const r = await get(path, ua, ip); return { status: r.status, body: await r.text(), headers: r.headers }; };
const js = async (path, ua, ip) => { const r = await get(path + (path.includes('?') ? '&' : '?') + 'format=json', ua, ip); return { status: r.status, body: await r.json() }; };
const today = () => new Date().toISOString().slice(0, 10);
const count = async () => (await (await get('/ai/count')).json()).days[today()] || 0;
const code = (body) => body.match(/your reading ([0-9A-Z]{4}-[0-9A-Z]{4})/)[1].replace('-', '');

test('the menu: every spread, a deal link each, the one rule', async () => {
    const m = await txt('/ai');
    assert.equal(m.status, 200);
    assert.match(m.body, /nobody draws the cards, not even you/);
    for (const id of ['one', 'three', 'us', 'choice', 'deeper', 'celtic']) assert.match(m.body, new RegExp(`/ai/deal\\?spread=${id}`));
    assert.equal(m.headers.get('x-robots-tag'), 'noindex, nofollow');
    const j = await js('/ai');
    assert.equal(j.body.spreads.length, 6);
    assert.ok(j.body.spreads.every((s) => s.deal.includes('format=json')));
});

test('one card at a time: dealt face down, turned by link, counted once at the first card', async () => {
    const before = await count();
    const d = await txt('/ai/deal?spread=three&q=What%20am%20I%20becoming%3F&name=Tester');
    assert.equal(d.status, 200);
    assert.match(d.body, /The house has dealt 3 cards for Past, present, future/);
    assert.match(d.body, /Question: “What am I becoming\?”/);
    assert.match(d.body, /Seal: [0-9a-f]{64}/);
    assert.equal((d.body.match(/face down\. Turn it: /g) || []).length, 3);
    assert.ok(!/salt/.test(d.body), 'the deal stays sealed until every card is turned');
    assert.equal(await count(), before, 'a deal alone is not counted');
    const c = code(d.body);
    const t1 = await txt(`/ai/r/${c}/turn/1`);
    assert.equal(t1.status, 200);
    assert.match(t1.body, /1\. Past: [A-Z][^\n]+\n {3}[^\n]+\n {3}[^\n]+\n {3}The painting: https:\/\/miruandmu\.github\.io\/tarot\/art\/c\d\d-[0-9a-f]{10}-l\.jpg/);
    assert.match(t1.body, /2\. Present: face down/);
    assert.equal(await count(), before + 1, 'counted at the first card');
    await txt(`/ai/r/${c}/turn/1`);
    await txt(`/ai/r/${c}/turn/2`);
    assert.equal(await count(), before + 1, 'never counted twice');
    const look = await txt(`/ai/r/${c}`);
    assert.match(look.body, /2 of 3 turned/);
});

test('all at once, and the seal opens true', async () => {
    const d = await js('/ai/deal?spread=celtic&reversals=no');
    assert.equal(d.status, 200);
    assert.equal(d.body.positions.length, 10);
    assert.ok(d.body.positions.every((p) => !p.turned && p.turn.includes('format=json')));
    const all = await js(new URL(d.body.links.all).pathname);
    assert.equal(all.body.complete, true);
    assert.ok(all.body.positions.every((p) => p.turned && p.card.reversed === false), 'reversals=no means upright');
    const { cards, salt } = all.body.disclosure;
    const seal = createHash('sha256').update(`{"cards":${JSON.stringify(cards)},"id":${JSON.stringify(all.body.id)},"salt":${JSON.stringify(salt)}}`).digest('hex');
    assert.equal(seal, all.body.seal);
    assert.deepEqual(cards, all.body.positions.map((p) => [p.card.index, p.card.reversed]));
    assert.equal(createHash('sha256').update(all.body.sealed_text).digest('hex'), all.body.seal, 'sealed_text hashes to the seal');
    const t = await txt(`/ai/r/${all.body.code}`);
    assert.match(t.body, /Every card is turned\. The seal opens:/);
    // the text page prints the exact sealed text, so an AI with any hash tool can check it as it stands
    const line = t.body.split('\n').find((l) => l.startsWith('{"cards":'));
    assert.equal(createHash('sha256').update(line).digest('hex'), all.body.seal);
});

test('crawlers and link previews: nothing dealt, nothing turned, nothing counted', async () => {
    const before = await count();
    for (const ua of ['Twitterbot/1.0', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
                      'facebookexternalhit/1.1', 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
                      'Slackbot-LinkExpanding 1.0', 'GPTBot/1.1', 'ClaudeBot/1.0']) {
        const r = await txt('/ai/deal?spread=one', ua);
        assert.equal(r.status, 200, ua);
        assert.match(r.body, /nothing dealt/, ua);
        assert.match(r.body, /agent=1/, ua);
    }
    const head = await get('/ai/deal?spread=one', AGENT, undefined, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    // a crawler on a real reading's turn link reads it as it stands; nothing turns
    const d = await txt('/ai/deal?spread=one');
    const c = code(d.body);
    const bot = await txt(`/ai/r/${c}/turn/1`, 'Twitterbot/1.0');
    assert.match(bot.body, /1\. The card: face down/);
    assert.equal(await count(), before, 'no crawler hit is ever counted');
    // the same link from a real agent turns the card
    const real = await txt(`/ai/r/${c}/turn/1`, CLAUDE);
    assert.match(real.body, /Every card is turned/);
    assert.equal(await count(), before + 1);
});

test('an agent misread as a crawler can say so', async () => {
    const r = await txt('/ai/deal?spread=one&agent=1', 'MyAgentBot/1.0');
    assert.equal(r.status, 200);
    assert.match(r.body, /The house has dealt 1 card/);
});

test('helpful refusals: no spread, a wrong code, a room code, too many at once', async () => {
    const none = await txt('/ai/deal');
    assert.equal(none.status, 400);
    assert.match(none.body, /Choose a spread first/);
    assert.equal((await txt('/ai/r/ZZZZZZZZ/turn/1')).status, 404);
    assert.equal((await txt('/ai/r/not-a-code')).status, 404);
    // a human room's code is not an AI reading's
    const room = await fetch(BASE + '/api/rooms', { method: 'POST', headers: { Origin: 'http://localhost:8790', 'CF-Connecting-IP': '10.2.0.1' }, body: '{}' });
    if (room.status === 201) {   // the local Worker allows localhost only with ALLOW_LOCAL; skip quietly otherwise
        const rc = (await room.json()).code;
        assert.equal((await txt(`/ai/r/${rc}/turn/1`)).status, 404);
    }
    const codes = [];
    for (let i = 0; i < 24; i++) codes.push((await get('/ai/deal?spread=one', AGENT, '10.9.9.9')).status);
    assert.ok(codes.includes(429), 'the deal limit steps in: ' + codes.join(','));
});
