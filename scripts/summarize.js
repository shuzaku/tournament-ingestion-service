// Reports what's actually in the DB for a set of games — run this after any
// `npm start` to see real numbers instead of scrolling back through logs.
//
// Usage:
//   node scripts/summarize.js                    # all 12 games
//   node scripts/summarize.js guilty-gear-strive   # just one
require('dotenv').config();

const db = require('../src/db/connection');
const Tournaments = require('../models/tournaments');
const TournamentEntrant = require('../models/tournament-entrants');
const TournamentSet = require('../models/tournament-sets');
const TournamentStanding = require('../models/tournament-standings');
const { resolveGameSelection } = require('../src/config/select-games');

async function summarizeGame(displayName) {
  const tournamentIds = await Tournaments.find({ SourceGame: displayName }, '_id SyncStatus').lean();

  const statusCounts = {};
  tournamentIds.forEach((t) => {
    statusCounts[t.SyncStatus] = (statusCounts[t.SyncStatus] || 0) + 1;
  });

  const ids = tournamentIds.map((t) => t._id);
  const [entrantCount, setCount, standingCount, linkedCount] = await Promise.all([
    TournamentEntrant.countDocuments({ TournamentId: { $in: ids } }),
    TournamentSet.countDocuments({ TournamentId: { $in: ids } }),
    TournamentStanding.countDocuments({ TournamentId: { $in: ids } }),
    TournamentEntrant.countDocuments({ TournamentId: { $in: ids }, PlayerId: { $ne: null } }),
  ]);

  console.log(`\n=== ${displayName} ===`);
  console.log(`Tournaments: ${tournamentIds.length} total`);
  Object.entries(statusCounts)
    .sort((a, b) => b[1] - a[1])
    .forEach(([status, count]) => console.log(`  ${status}: ${count}`));
  console.log(`Entrants: ${entrantCount} (${linkedCount} linked to an existing Player, ${entrantCount - linkedCount} unmatched)`);
  console.log(`Sets: ${setCount}`);
  console.log(`Standings: ${standingCount}`);
}

async function main() {
  const games = resolveGameSelection(process.argv.slice(2));
  await db.connect();

  for (const game of games) {
    await summarizeGame(game.displayName);
  }

  await db.disconnect();
}

main().catch((err) => {
  console.error('[summarize] failed:', err);
  process.exitCode = 1;
});
