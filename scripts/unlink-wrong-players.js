// Takes results off player pages where the old "closest name" guess put them by
// mistake. See src/matching/find-wrong-links.js for which ones. Brackets,
// scores and placements stay; the name in the bracket just stops being a link.
//
//   node scripts/unlink-wrong-players.js                  # list them, change nothing
//   node scripts/unlink-wrong-players.js --apply          # save
//   node scripts/unlink-wrong-players.js --undo <logs/unlinked-entrants-….json>
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const db = require('../src/db/connection');
const TournamentEntrant = require('../models/tournament-entrants');
const TournamentStanding = require('../models/tournament-standings');
const { loadPlayers } = require('../src/matching/link-players');
const { findWrongLinks } = require('../src/matching/find-wrong-links');

async function plan() {
  const [{ players, index }, entrants, videos] = await Promise.all([
    loadPlayers(),
    TournamentEntrant.find({ PlayerId: { $ne: null } }, 'TournamentId RawName PlayerId StartggPlayerId MatchMethod MatchConfidence Source').lean(),
    db.mongoose.connection.db.collection('tournament-matches')
      .find({ TournamentId: { $ne: null } }, { projection: { TournamentId: 1, Team1Players: 1, Team2Players: 1 } }).toArray(),
  ]);
  return findWrongLinks(index, players, entrants, videos);
}

// One line per name and page: "Shark -> sharkz x28".
function print(title, rows) {
  const pages = new Set(rows.map((r) => String(r.player._id)));
  console.log(`\n${title}: ${rows.length} results on ${pages.size} pages`);
  const lines = new Map();
  rows.forEach((r) => {
    const line = `${r.entrant.RawName} -> ${r.player.Name} [${r.doubt || r.reason}]`;
    lines.set(line, (lines.get(line) || 0) + 1);
  });
  [...lines].sort((a, b) => b[1] - a[1]).forEach(([line, count]) => console.log(`  ${line} x${count}`));
}

// Entrants and their placements, changed only if they still hold what we expect.
async function relink(rows, from, to) {
  const result = await TournamentEntrant.bulkWrite(rows.map((r) => ({
    updateOne: { filter: { _id: r.entrantId, PlayerId: from(r).PlayerId }, update: { $set: to(r) } },
  })));
  await TournamentStanding.bulkWrite(rows.map((r) => ({
    updateMany: { filter: { EntrantId: r.entrantId, PlayerId: from(r).PlayerId }, update: { $set: { PlayerId: to(r).PlayerId } } },
  })));
  return result.modifiedCount;
}
const linked = (r) => ({ PlayerId: r.playerId, MatchMethod: r.matchMethod, MatchConfidence: r.matchConfidence });
const unlinked = () => ({ PlayerId: null, MatchMethod: 'unmatched' });

async function main() {
  await db.connect();
  const undo = process.argv.indexOf('--undo');
  if (undo !== -1) {
    const rows = JSON.parse(fs.readFileSync(process.argv[undo + 1], 'utf8'));
    console.log(`linked ${await relink(rows, unlinked, linked)} of ${rows.length} result(s) again`);
    return;
  }

  const { wrong, held } = await plan();
  print('Would unlink', wrong);
  print('Left alone, may be the same person', held);
  if (!process.argv.includes('--apply')) {
    console.log('\nNothing was changed. Add --apply to save.');
    return;
  }
  const rows = wrong.map(({ entrant, player }) => ({
    entrantId: entrant._id, rawName: entrant.RawName, playerId: player._id, playerName: player.Name,
    matchMethod: entrant.MatchMethod, matchConfidence: entrant.MatchConfidence,
  }));
  const file = path.join(__dirname, '..', 'logs', `unlinked-entrants-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify(rows, null, 2));
  console.log(`\nUnlinked ${await relink(rows, linked, unlinked)} of ${rows.length}. To undo: --undo ${file}`);
}

if (require.main === module) {
  main()
    .catch((err) => { console.error(err); process.exitCode = 1; })
    .finally(() => db.disconnect());
}

module.exports = { plan };
