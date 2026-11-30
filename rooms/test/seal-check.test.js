// The page's own seal check (seal.js → ArcanaSeal.check), run as the page runs it.
// A finished reading must match its seal AND, for a room, the seal this browser first saw.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ctx = { window: {}, TextEncoder };
vm.runInNewContext(readFileSync(ROOT + '../seal.js', 'utf8'), ctx);
const { sealOf, check } = ctx.window.ArcanaSeal;

function finished(id, cards, salt) {
    return { id, seal: sealOf(id, cards, salt), complete: true, disclosure: { cards, salt },
             positions: cards.map(([card, reversed]) => ({ turned: true, card, reversed })) };
}
const A = finished('room-ab12-x', [[3, false], [40, true], [77, false]], 'aa'.repeat(16));

test('a reading that matches its seal, dealt here or by our own server', () => {
    assert.equal(check(A, undefined), 'true');
});

test('a room reading whose seal this browser saw face-down', () => {
    assert.equal(check(A, { seal: A.seal, sealed: true }), 'true');
});

test('arriving after every card turned: the cards match, but the seal was never seen beforehand', () => {
    assert.equal(check(A, { seal: A.seal, sealed: false }), 'matches');
});

test('a different, internally consistent commitment at the end is caught (the Inspector’s case)', () => {
    const swapped = finished(A.id, [[5, false], [40, true], [77, false]], 'bb'.repeat(16));
    assert.equal(check(swapped, undefined), 'true', 'consistent on its own…');
    assert.equal(check(swapped, { seal: A.seal, sealed: true }), 'bad', '…but not the seal shown face-down');
});

test('cards on the mat that differ from the disclosure fail', () => {
    const r = finished(A.id, A.disclosure.cards, A.disclosure.salt);
    r.positions[1] = { turned: true, card: 41, reversed: true };
    assert.equal(check(r, { seal: r.seal, sealed: true }), 'bad');
});

test('a wrong salt, a missing disclosure, or nothing at all fail', () => {
    assert.equal(check(Object.assign({}, A, { disclosure: { cards: A.disclosure.cards, salt: 'cc'.repeat(16) } })), 'bad');
    assert.equal(check(Object.assign({}, A, { disclosure: undefined })), 'bad');
    assert.equal(check(null), 'bad');
});

test('reversed may come as false or be left out on an upright card', () => {
    const r = finished('local-1', [[0, false]], 'dd'.repeat(16));
    delete r.positions[0].reversed;
    assert.equal(check(r), 'true');
});
