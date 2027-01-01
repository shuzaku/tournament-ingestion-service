const assert = require('assert');
const { planRestoredPlayers } = require('../src/matching/plan-restored-players');

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('ok', name); };
const row = (matchId, missingId, name, o = {}) => ({ matchId, missingId, name, sureness: 'Description only', gameId: 'g1', event: 'CEO', ...o });
const page = (id, name, accounts = [], games = []) => ({ id, name, accounts: new Set(accounts), games: new Set(games) });
const plan = (rows, pages = [], skip) => planRestoredPlayers({ rows, pages, skip });
const counts = (p) => [p.create.length, p.join.length, p.hold.length];

test('a name nobody has gets its page back', () => {
  const p = plan([row('m1', 'x', 'Farzeen'), row('m2', 'x', 'Farzeen')]);
  assert.deepEqual(counts(p), [1, 0, 0]); assert.deepEqual(p.create[0].ids, ['x']); assert.deepEqual(p.create[0].videos, ['m1', 'm2']);
});
test('several ids with one name become one page, under the most used id', () => {
  const p = plan([row('m1', 'x', 'Riodan!'), row('m2', 'y', 'Riodan'), row('m3', 'y', 'Riodan')]);
  assert.deepEqual(counts(p), [1, 0, 0]); assert.deepEqual(p.create[0].ids, ['y', 'x']); assert.equal(p.create[0].name, 'Riodan');
});
test('one account with two spellings is one person', () => {
  const p = plan([row('m1', 'x', 'Silicon', { account: 5 }), row('m2', 'y', 'Silic0n', { account: 5 })]);
  assert.deepEqual(counts(p), [1, 0, 0]); assert.equal(p.create[0].ids.length, 2);
});
test('two accounts with one name are held', () => {
  assert.deepEqual(counts(plan([row('m1', 'x', 'Jack', { account: 5 }), row('m2', 'y', 'Jack', { account: 6 })])), [0, 0, 1]);
});
test('an account that is on a page joins it when the names fit', () => {
  const p = plan([row('m1', 'x', 'Bigdame21', { account: 5, linkedTo: 'p' })], [page('p', 'bigdame', ['5'])]);
  assert.deepEqual(counts(p), [0, 1, 0]); assert.equal(p.join[0].page.id, 'p');
  assert.deepEqual(counts(plan([row('m1', 'x', 'Draco', { account: 5, linkedTo: 'p' })], [page('p', 'Dracov', ['5'])])), [0, 0, 1]);
});
test('a page with the name joins only when the game or account fits', () => {
  assert.deepEqual(counts(plan([row('m1', 'x', 'Kuro')], [page('p', 'kuro', [], ['g1'])])), [0, 1, 0]);
  assert.deepEqual(counts(plan([row('m1', 'x', 'Kuro')], [page('p', 'kuro', [], ['g2'])])), [0, 0, 1]);
  assert.deepEqual(counts(plan([row('m1', 'x', 'Kuro', { account: 5 })], [page('p', 'kuro', ['6'], ['g1'])])), [0, 0, 1]);
});
test('a page marked as someone else is never joined', () => {
  assert.deepEqual(counts(plan([row('m1', 'x', 'Kuro', { notPage: 'p' })], [page('p', 'kuro', [], ['g1'])])), [0, 0, 1]);
});
test('an account found on a page with another name is held', () => {
  assert.deepEqual(counts(plan([row('m1', 'x', 'Riodan', { account: 5 })], [page('p', 'reshiki', ['5'])])), [0, 0, 1]);
});
test('two pages with the name are held', () => {
  assert.deepEqual(counts(plan([row('m1', 'x', 'Kuro')], [page('p', 'kuro', [], ['g1']), page('q', 'Kuro', [], ['g1'])])), [0, 0, 1]);
});
test('a nearly identical name in the same game is held', () => {
  assert.deepEqual(counts(plan([row('m1', 'x', 'MightyUnjusts')], [page('p', 'MightyUnjust', [], ['g1'])])), [0, 0, 1]);
});
test('one name in different games at different events is held', () => {
  assert.deepEqual(counts(plan([row('m1', 'x', 'Slow'), row('m2', 'y', 'Slow', { gameId: 'g2', event: 'EVO' })])), [0, 0, 1]);
  assert.deepEqual(counts(plan([row('m1', 'x', 'Slow', { account: 5 }), row('m2', 'y', 'Slow', { gameId: 'g2', event: 'EVO' })])), [0, 0, 1]);
  assert.deepEqual(counts(plan([row('m1', 'x', 'Slow'), row('m2', 'y', 'Slow', { gameId: 'g2' })])), [1, 0, 0]);
});
test('nobody ends up playing themselves', () => {
  assert.deepEqual(counts(plan([row('m1', 'x', 'Jr'), row('m1', 'y', 'JR')])), [0, 0, 1]);
  assert.deepEqual(counts(plan([row('m1', 'x', 'Kuro', { opponentId: 'p' })], [page('p', 'kuro', [], ['g1'])])), [0, 0, 1]);
});
test('unsure, unnamed and skipped rows are ignored', () => {
  assert.deepEqual(counts(plan([row('m1', 'x', 'A', { sureness: 'Check' }), row('m2', 'y', null, { sureness: 'Not found' }), row('m3', 'z', 'B')], [], new Set(['z']))), [0, 0, 0]);
});
test('a decision settles a held player', () => {
  const rows = [row('m1', 'x', 'Kuro')]; const pages = [page('p', 'kuro', [], ['g2'])];
  const go = (d) => planRestoredPlayers({ rows, pages, decisions: { Kuro: d } });
  assert.equal(go({ join: 'p' }).join[0].page.id, 'p');
  assert.equal(go({ create: 'Kuro (Rivals)' }).create[0].name, 'Kuro (Rivals)');
  assert.throws(() => go({ create: 'KURO' }), /already a page/); assert.throws(() => go({ join: 'zz' }), /no page/);
});
test('a decision cannot make someone play themselves', () => {
  const p = planRestoredPlayers({ rows: [row('m1', 'x', 'Kuro', { opponentId: 'p' })], pages: [page('p', 'kuro', [], ['g2'])], decisions: { Kuro: { join: 'p' } } });
  assert.deepEqual(counts(p), [0, 0, 1]);
});
console.log(`${n} tests passed`);
