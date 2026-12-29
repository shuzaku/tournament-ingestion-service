// Run: node scripts/test-choose-player.js
const assert = require('assert');
const { buildIndex, choosePlayer } = require('../src/matching/choose-player');

const index = buildIndex(
  [
    { _id: 'chris', Name: 'Chris G', Slug: 'chris-g-1' },
    { _id: 'hato', Name: 'Hato' },
    { _id: 'walker', Name: 'endingwalker' },
    { _id: 'ak', Name: 'AK' },
    { _id: 'punk', Name: 'Punk' },
    { _id: 'pink', Name: 'pink' },
    { _id: 'dup1', Name: 'dup name' },
    { _id: 'dup2', Name: 'dup-name' },
  ],
  [
    { startggPlayerId: 1, playerId: 'punk', matchMethod: 'exact-name', count: 9 },
    { startggPlayerId: 1, playerId: 'pink', matchMethod: 'exact-name', count: 2 },
    { startggPlayerId: 2, playerId: 'walker', matchMethod: 'manual', count: 1 },
    { startggPlayerId: 3, playerId: 'pink', matchMethod: 'exact-name', count: 1 },
    { startggPlayerId: 4, playerId: 'deleted', matchMethod: 'exact-name', count: 5 },
    { startggPlayerId: 5, playerId: 'hato', matchMethod: 'exact-name', count: 3 },
    { startggPlayerId: 6, playerId: 'hato', matchMethod: 'manual', count: 1 },
  ],
  [
    { startggPlayerId: 5, playerId: 'hato' },
    { startggPlayerId: 6, playerId: 'hato' },
    { startggPlayerId: 7, playerId: 'walker' },
  ]
);

const cases = [
  ['a similar name is not a match', 'Chris', 9, null],
  ['one letter more is not a match', 'Chato', 9, null],
  ['exact name, any case', 'HATO ', 9, 'hato/exact-name'],
  ['exact slug', 'chris-g-1', null, 'chris/exact-slug'],
  ['only the spacing differs', 'Ending Walker', 9, 'walker/fuzzy'],
  ['short tags must match exactly', 'A.K', 9, null],
  ['two profiles fit, so no guess', 'dupname', 9, null],
  ['known account with a new tag', 'whatever', 1, 'punk/account'],
  ['known account using a tag that is someone else', 'pink', 1, 'punk/account'],
  ['a link made by hand wins', 'Hato', 2, 'walker/account'],
  ['one earlier link loses to an exact name', 'Hato', 3, 'hato/exact-name'],
  ['links to deleted profiles are ignored', 'zzz', 4, null],
  ['a separated account stays off that player', 'Hato', 5, null],
  ['a separated account can still be someone else', 'Punk', 5, 'punk/exact-name'],
  ['a later link made by hand beats the separation', 'Hato', 6, 'hato/account'],
  ['separated, spelled loosely', 'Ending Walker', 7, null],
  ['source without accounts', 'Punk', null, 'punk/exact-name'],
];

for (const [label, name, account, expected] of cases) {
  const link = choosePlayer(index, name, account);
  assert.strictEqual(link ? `${link.playerId}/${link.method}` : null, expected, label);
}
console.log(`choose-player: ${cases.length} cases passed`);
