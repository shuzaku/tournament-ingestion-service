// Run: node scripts/test-find-wrong-links.js
const assert = require('assert');
const { buildIndex } = require('../src/matching/choose-player');
const { findWrongLinks } = require('../src/matching/find-wrong-links');

const players = ['Hato', 'TY', 'NuckleDu', 'Charchareal', 'Nitro'].map((Name) => ({ _id: Name, Name }));
const index = buildIndex(players, [{ startggPlayerId: 50, playerId: 'Nitro', matchMethod: 'manual', count: 1 }]);
const link = (_id, RawName, PlayerId, StartggPlayerId, MatchMethod = 'fuzzy', more = {}) =>
  ({ _id, TournamentId: 't', RawName, PlayerId, StartggPlayerId, MatchMethod, MatchConfidence: 0.89, Source: 'startgg', ...more });
const elsewhere = { TournamentId: 'other' };
const hato = link('real', 'Hato', 'Hato', 1, 'exact-name', elsewhere);
const video = (Id) => ({ TournamentId: 't', Team1Players: [{ Id }], Team2Players: [{ Id: 'x' }] });

const cases = [
  ['the page belongs to another account', [hato, link('e', 'Chato', 'Hato', 2)], [], 'e', ''],
  ['the page has no known owner', [link('e', 'Chato', 'Hato', 2)], [], '', ''],
  ['two guesses prove nothing about each other', [link('e', 'Chato', 'Hato', 2), link('f', 'Hatoo', 'Hato', 3, 'fuzzy', elsewhere)], [], '', ''],
  ['the page owner under another tag', [hato, link('e', 'Chato', 'Hato', 1)], [], '', ''],
  ['no account, and not in the same event', [hato, link('e', 'Chato', 'Hato', null)], [], '', ''],
  ['no account, but the real one is in the event', [{ ...hato, TournamentId: 't' }, link('e', 'Chato', 'Hato', null)], [], 'e', ''],
  ['the same event read from two sources', [{ ...hato, TournamentId: 't', StartggPlayerId: null }, link('e', 'Chato', 'Hato', null, 'fuzzy', { Source: 'liquipedia' })], [], '', ''],
  ['linked by hand', [hato, link('e', 'Chato', 'Hato', 2, 'manual')], [], '', ''],
  ['linked by exact name', [hato, link('e', 'Hato', 'Hato', 2, 'exact-name')], [], '', ''],
  ['a video shows that player', [hato, link('e', 'Chato', 'Hato', 2)], [video('Hato')], '', 'e'],
  ['a video shows the real one', [{ ...hato, TournamentId: 't' }, link('e', 'Chato', 'Hato', 2)], [video('Hato')], 'e', ''],
  ['only the spacing differs', [link('real', 'TY', 'TY', 1, 'exact-name', elsewhere), link('e', 'T Y', 'TY', 2)], [], '', 'e'],
  ['a team tag was added', [link('real', 'NuckleDu', 'NuckleDu', 1, 'exact-name', elsewhere), link('e', 'SR NuckleDu', 'NuckleDu', 2)], [], '', 'e'],
  ['a long, nearly identical name', [link('real', 'Charchareal', 'Charchareal', 1, 'exact-name', elsewhere), link('e', 'Charcharreal', 'Charchareal', 2, 'fuzzy', { MatchConfidence: 0.97 })], [], '', 'e'],
  ['today\'s rules link it to a page', [hato, link('e', 'Chato', 'Hato', 50)], [], '', ''],
];

for (const [label, entrants, videos, wrong, held] of cases) {
  const result = findWrongLinks(index, players, entrants, videos);
  assert.strictEqual(result.wrong.map((r) => r.entrant._id).join(' '), wrong, label);
  assert.strictEqual(result.held.map((r) => r.entrant._id).join(' '), held, `${label} (held)`);
}
console.log(`find-wrong-links: ${cases.length} cases passed`);
