// Run: node scripts/test-find-shared-pages.js
const assert = require('assert');
const { buildIndex } = require('../src/matching/choose-player');
const { findSharedPages } = require('../src/matching/find-shared-pages');

const players = ['Zero', 'Punk', 'Ken'].map((Name) => ({ _id: Name, Name }));
const index = buildIndex(players, [
  { startggPlayerId: 70, playerId: 'Punk', matchMethod: 'exact-name', count: 20 },
  { startggPlayerId: 80, playerId: 'Punk', matchMethod: 'exact-name', count: 9 },
  { startggPlayerId: 80, playerId: 'Ken', matchMethod: 'exact-name', count: 9 },
]);
const tournaments = Array.from({ length: 30 }, (_, i) => ({ _id: `t${i}`, SourceGame: i % 2 ? 'A' : 'B', EventDate: new Date(2024, i, 1) }));
// `count` events for one account, from event number `from` on.
const play = (account, from, count, PlayerId = 'Zero', MatchMethod = 'exact-name') => Array.from({ length: count }, (_, i) => ({
  _id: `${account}-t${from + i}`, TournamentId: `t${from + i}`, RawName: 'Zero', StartggPlayerId: account, PlayerId, MatchMethod,
}));
const others = [901, 902, 903].flatMap((a) => play(a, 0, 1, null, 'unmatched')); // makes the name a common one
const filmed = (account, t) => ({
  entrants: [{ _id: `ken-${t}`, TournamentId: t, RawName: 'Ken', StartggPlayerId: 5, PlayerId: 'Ken', MatchMethod: 'exact-name' }],
  sets: [{ TournamentId: t, Entrant1Id: `${account}-${t}`, Entrant2Id: `ken-${t}` }],
  videos: [{ TournamentId: t, Team1Players: [{ Id: 'Ken' }], Team2Players: [{ Id: 'Zero' }] }],
});
const both = (a, b) => ({ entrants: [...a.entrants, ...b.entrants], sets: [...a.sets, ...b.sets], videos: [...a.videos, ...b.videos] });
const none = { entrants: [], sets: [], videos: [] };

const cases = [
  ['a common name', [...play(1, 0, 9), ...play(2, 10, 1), ...play(1, 12, 1), ...others], none, '2', '', '', 0],
  ['a rare name could be a second account', [...play(1, 0, 9), ...play(2, 10, 1), ...play(1, 12, 1)], none, '', '', '2', 0],
  ['both in one event, even with a rare name', [...play(1, 0, 9), ...play(2, 3, 1)], none, '2', '', '', 0],
  ['one stops before the other starts', [...play(1, 0, 9), ...play(2, 10, 2), ...others], none, '', '', '2', 0],
  ['no clear owner', [...play(1, 0, 4), ...play(2, 2, 3), ...others], none, '', '', '', 1],
  ['too few results to call an owner', [...play(1, 0, 3), ...play(2, 1, 1), ...others], none, '', '', '', 1],
  ['a video shows whose page it is', [...play(1, 0, 3), ...play(2, 1, 2), ...others], filmed(1, 't2'), '2', '', '', 0],
  ['one video against many more results', [...play(1, 0, 3), ...play(2, 1, 20), ...others], filmed(1, 't0'), '', '', '', 1],
  ['two people on video', [...play(1, 0, 9), ...play(2, 3, 2), ...others], both(filmed(1, 't2'), filmed(2, 't4')), '', '', '', 1],
  ['known as someone else, but on this page\'s videos', [...play(1, 0, 9), ...play(70, 10, 1)], filmed(70, 't10'), '', '', '', 1],
  ['linked by hand stays', [...play(1, 0, 9), ...play(2, 3, 1, 'Zero', 'manual')], none, '1', '', '', 0],
  ['already known as someone else', [...play(1, 0, 2), ...play(70, 3, 9)], none, '', '70', '', 0],
  ['as often on this page as on the other', [...play(1, 0, 2), ...play(70, 3, 20)], none, '', '', '1', 0],
  ['tied between two other pages', [...play(1, 0, 9), ...play(80, 10, 1)], none, '', '', '80', 0],
  ['a single account', play(1, 0, 9), none, '', '', '', 0],
  ['lookalike names are left to the other script', [...play(1, 0, 9), ...play(2, 3, 1, 'Zero', 'fuzzy')], none, '', '', '', 0],
];

for (const [label, entrants, film, strangers, elsewhere, unsure, noOwner] of cases) {
  const result = findSharedPages(index, players, [...entrants, ...film.entrants], tournaments, film.sets, film.videos);
  const ids = (rows) => rows.map((r) => r.account.id).join(' ');
  assert.deepStrictEqual([ids(result.strangers), ids(result.elsewhere), ids(result.unsure), result.noOwner.length], [strangers, elsewhere, unsure, noOwner], label);
}
console.log(`find-shared-pages: ${cases.length} cases passed`);
