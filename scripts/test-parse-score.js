// Run: node scripts/test-parse-score.js
const assert = require('assert');
const { parseDisplayScore: score } = require('../src/startgg/parse-score');

// Real results from start.gg
assert.deepEqual(score('Kayne 2 - JakeRyan 0', 'Kayne', 'JakeRyan'), [2, 0]);
assert.deepEqual(score('Solary | Yasha 2 - tako956402 1', 'Solary | Yasha', 'tako956402'), [2, 1], 'digits in a name');
assert.deepEqual(score('1MOM69 | Nega 3 - Sori 0', '1MOM69 | Nega', 'Sori'), [3, 0], 'digits in a team tag');
assert.deepEqual(score('BrakeFlewwiid 3 - 14K | Son_Dula 0', 'BrakeFlewwiid', '14K | Son_Dula'), [3, 0]);
assert.deepEqual(score('TF | | Biscuit 3 - MarsSpitsBars 0', 'TF | | Biscuit', 'MarsSpitsBars'), [3, 0]);

// Awkward names
assert.deepEqual(score('Player 1 2 - Player 2 3', 'Player 1', 'Player 2'), [2, 3], 'names ending in a number');
assert.deepEqual(score('A - 1 2 - B - 2 0', 'A - 1', 'B - 2'), [2, 0], 'dashes in names');
assert.deepEqual(score('7 0 - 77 2', '7', '77'), [0, 2], 'names that are only numbers');
assert.deepEqual(score('Two  Spaces 2 - Other 1', 'Two  Spaces', 'Other '), [2, 1]);
assert.deepEqual(score('B 0 - A 3', 'A', 'B'), [3, 0], 'listed the other way round');
assert.deepEqual(score('A 3 - B -1', 'A', 'B'), [3, -1]);

// Nothing to read, or not what was expected: no score rather than a guess
assert.deepEqual(score('3 - 1', 'A', 'B'), [3, 1]);
assert.deepEqual(score('DQ', 'Player1', 'Player2'), [null, null]);
assert.deepEqual(score('Player1 W - Player2 L', 'Player1', 'Player2'), [null, null]);
assert.deepEqual(score('Old Name1 2 - Player2 0', 'New Name', 'Player2'), [null, null]);
assert.deepEqual(score('Player1 2 - Player2 0', null, null), [null, null]);
assert.deepEqual(score(null, 'A', 'B'), [null, null]);

console.log('ok');
