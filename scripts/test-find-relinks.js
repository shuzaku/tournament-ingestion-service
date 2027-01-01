// Run: node scripts/test-find-relinks.js
const assert = require('assert');
const { buildIndex } = require('../src/matching/choose-player');
const { findRelinks } = require('../src/matching/find-relinks');

const index = buildIndex(
  ['Ken', 'Luke', 'Juri'].map((Name) => ({ _id: Name.toLowerCase(), Name })),
  [{ startggPlayerId: 9, playerId: 'juri', matchMethod: 'manual', count: 1 }]
);
const entrant = (_id, RawName, StartggPlayerId, PlayerId = null) => ({ _id, TournamentId: 't', RawName, StartggPlayerId, PlayerId });
const set = (Entrant1Id, Entrant2Id) => ({ TournamentId: 't', Entrant1Id, Entrant2Id });
const video = (a, b, TournamentId = 't') => ({ TournamentId, Team1Players: [{ Id: a }], Team2Players: [{ Id: b }] });

const ken = entrant('e1', 'Ken', 1);
const luke = entrant('e2', 'Luke', 2);
const lukeLinked = entrant('e2', 'Luke', 2, 'luke');
const sets = [set('e1', 'e2')];

const cases = [
  ['both people are in a video', [ken, luke], sets, [video('luke', 'ken')], [], 'e1=ken e2=luke', ''],
  ['the other person is already linked', [ken, lukeLinked], sets, [video('ken', 'luke')], [], 'e1=ken', ''],
  ['no video of that pairing', [ken, luke], sets, [video('ken', 'juri')], [], '', ''],
  ['the video is from another event', [ken, luke], sets, [video('ken', 'luke', 'other')], [], '', ''],
  ['they never played each other', [ken, luke], [], [video('ken', 'luke')], [], '', ''],
  ['team videos prove nothing', [ken, luke], sets, [{ TournamentId: 't', Team1Players: [{ Id: 'ken' }, { Id: 'juri' }], Team2Players: [{ Id: 'luke' }] }], [], '', ''],
  ['same account as before', [ken, lukeLinked], sets, [video('ken', 'luke')], [{ playerId: 'ken', startggPlayerId: 1 }], 'e1=ken', ''],
  ['the page belongs to another account', [ken, lukeLinked], sets, [video('ken', 'luke')], [{ playerId: 'ken', startggPlayerId: 7 }], '', 'e1'],
  ['the page already has this account and another', [ken, lukeLinked], sets, [video('ken', 'luke')], [{ playerId: 'ken', startggPlayerId: 1 }, { playerId: 'ken', startggPlayerId: 7 }], 'e1=ken', ''],
  ['known by account, with a second account', [entrant('e1', 'new tag', 9), lukeLinked], sets, [video('juri', 'luke')], [{ playerId: 'juri', startggPlayerId: 8 }], 'e1=juri', ''],
  ['someone else in the event is that player', [ken, lukeLinked, entrant('e3', 'K', null, 'ken')], sets, [video('ken', 'luke')], [], '', 'e1'],
  ['two accounts claim one page', [ken, lukeLinked, entrant('e3', 'Ken', 3)], [...sets, set('e3', 'e2')], [video('ken', 'luke')], [], '', 'e1 e3'],
  ['source without accounts', [entrant('e1', 'Ken', null), lukeLinked], sets, [video('ken', 'luke')], [], 'e1=ken', ''],
];

for (const [label, entrants, s, videos, accounts, links, held] of cases) {
  const result = findRelinks(index, entrants, s, videos, accounts);
  assert.strictEqual(result.links.map((l) => `${l.entrant._id}=${l.playerId}`).join(' '), links, label);
  assert.strictEqual(result.held.map((l) => l.entrant._id).join(' '), held, `${label} (held)`);
}
console.log(`find-relinks: ${cases.length} cases passed`);
