// Run: node scripts/test-split-page.js
const assert = require('assert');
const { planSplit } = require('../src/matching/split-page');

const page = { _id: 'P', Name: 'Zero' };
const entrants = [1, 1, 2, 3, null].map((a, i) => ({ _id: `e${i}`, StartggPlayerId: a, PlayerId: 'P', MatchMethod: 'exact-name', MatchConfidence: 1 }));
const ids = (rows) => rows.map((r) => r.entrantId).join(' ');

const plan = planSplit(page, entrants, { keep: [1], move: [2] });
assert.deepStrictEqual([ids(plan.keep), ids(plan.move), ids(plan.off), ids(plan.noAccount)], ['e0 e1', 'e2', 'e3', 'e4']);
assert.deepStrictEqual(plan.keep[0].after, { PlayerId: 'P', MatchMethod: 'manual', MatchConfidence: 1, NotPlayerId: null });
assert.deepStrictEqual(plan.move[0].after, { PlayerId: 'NEW', MatchMethod: 'manual', MatchConfidence: 1, NotPlayerId: 'P' });
assert.deepStrictEqual(plan.off[0].after, { PlayerId: null, MatchMethod: 'unmatched', MatchConfidence: 1, NotPlayerId: 'P' });
assert.deepStrictEqual(plan.off[0].before, { PlayerId: 'P', MatchMethod: 'exact-name', MatchConfidence: 1, NotPlayerId: null });
assert.throws(() => planSplit(page, entrants, { keep: [1], move: [1] }), /named twice/);
assert.throws(() => planSplit(page, entrants, { keep: [1], move: [99] }), /not on this page/);
assert.throws(() => planSplit(page, entrants, { keep: [1], move: [] }), /at least one/);
const unsure = planSplit(page, entrants, { keep: [1], move: [2], leave: [3] });
assert.deepStrictEqual([ids(unsure.left), ids(unsure.off)], ['e3', '']);
assert.throws(() => planSplit(page, entrants, { keep: [1], move: [2], leave: [2] }), /named twice/);
console.log('split-page: 10 checks passed');
