// node scripts/test-plan-moved-results.js
const assert = require('node:assert');
const { planMovedResults } = require('../src/matching/plan-moved-results');

let n = 0;
const test = (name, fn) => { fn(); n += 1; console.log(`ok ${name}`); };
const players = [{ _id: 'hato', Name: 'Hato' }, { _id: 'chato', Name: 'Chato' }];
const entrant = (id, extra = {}) => ({ _id: id, TournamentId: 't1', RawName: 'Chato', PlayerId: 'hato', MatchMethod: 'fuzzy', MatchConfidence: 0.88, ...extra });
const go = (entrants, ...decisions) => planMovedResults({ entrants, players, decisions });

test('moves a result to the right page', () => {
  const { rows, problems } = go([entrant('e')], { entrantId: 'e', from: 'hato', to: 'chato' });
  assert.deepEqual(problems, []);
  assert.deepEqual(rows[0].after, { PlayerId: 'chato', MatchMethod: 'exact-name', MatchConfidence: 1, NotPlayerId: null });
  assert.deepEqual(rows[0].before, { PlayerId: 'hato', MatchMethod: 'fuzzy', MatchConfidence: 0.88, NotPlayerId: null });
});
test('takes a stranger off and remembers who they are not', () => {
  const { rows } = go([entrant('e')], { entrantId: 'e', from: 'hato', not: 'chato' });
  assert.deepEqual(rows[0].after, { PlayerId: null, MatchMethod: 'unmatched', MatchConfidence: 0.88, NotPlayerId: 'chato' });
});
test('refuses anything that changed since it was decided', () => {
  assert.match(go([entrant('e', { PlayerId: 'x' })], { entrantId: 'e', from: 'hato' }).problems[0], /another page/);
  assert.match(go([], { entrantId: 'e', from: 'hato' }).problems[0], /no longer exists/);
  assert.match(go([entrant('e', { MatchMethod: 'manual' })], { entrantId: 'e', from: 'hato' }).problems[0], /by hand/);
});
test('refuses a page that does not exist, a repeat and a contradiction', () => {
  assert.match(go([entrant('e')], { entrantId: 'e', from: 'hato', to: 'zz' }).problems[0], /does not exist/);
  assert.match(go([entrant('e')], { entrantId: 'e', from: 'hato' }, { entrantId: 'e', from: 'hato' }).problems[0], /twice/);
  assert.match(go([entrant('e')], { entrantId: 'e', from: 'hato', to: 'chato', not: 'chato' }).problems[0], /both/);
});
test('refuses to enter one player twice in an event', () => {
  const d = (id) => ({ entrantId: id, from: 'hato', to: 'chato' });
  assert.match(go([entrant('e'), entrant('f', { PlayerId: 'chato' })], d('e')).problems[0], /already in that event/);
  assert.equal(go([entrant('e'), entrant('f')], d('e'), d('f')).problems.length, 2);
  assert.equal(go([entrant('e'), entrant('f', { TournamentId: 't2' })], d('e'), d('f')).problems.length, 0);
});
console.log(`${n} tests passed`);
