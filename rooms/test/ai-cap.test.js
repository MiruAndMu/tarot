// The AI door's daily ceiling, with a tiny one: its own Worker and storage, so the other tests keep the real one.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8798, BASE = `http://localhost:${PORT}`, CAP = 3;
const STATE = mkdtempSync(join(tmpdir(), 'tarot-ai-cap-'));
const AGENT = 'Mozilla/5.0 (compatible; Claude-User/1.0)';
let dev, ipn = 0;

before(async () => {
    dev = spawn('npx', ['wrangler', 'dev', '--port', String(PORT), '--persist-to', STATE, '--var', `AI_DAILY_CAP:${CAP}`],
                { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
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
const deal = (ua, ip) => fetch(BASE + '/ai/deal?spread=one', { headers: { 'User-Agent': ua || AGENT, 'CF-Connecting-IP': ip || '10.3.0.' + (++ipn) } });

test('the whole door deals only so many a day, from any number of addresses', async () => {
    // a crawler and a malformed deal spend nothing
    assert.match(await (await deal('Twitterbot/1.0')).text(), /nothing dealt/);
    assert.equal((await fetch(BASE + '/ai/deal?spread=nope', { headers: { 'User-Agent': AGENT } })).status, 400);
    for (let i = 0; i < CAP; i++) assert.equal((await deal()).status, 200, 'deal ' + (i + 1));
    const over = await deal();
    assert.equal(over.status, 429);
    assert.match(await over.text(), /dealt all its AI readings for today\. It deals again at 00:00 UTC/);
    const j = await (await fetch(BASE + '/ai/deal?spread=one&format=json', { headers: { 'User-Agent': AGENT, 'CF-Connecting-IP': '10.3.9.9' } })).json();
    assert.match(j.error, /00:00 UTC/);
    // reading, turning and the menu go on as before
    assert.equal((await fetch(BASE + '/ai')).status, 200);
    const days = (await (await fetch(BASE + '/ai/count')).json()).days;
    assert.ok(Object.keys(days).every((k) => !k.startsWith('dealt')));
});
