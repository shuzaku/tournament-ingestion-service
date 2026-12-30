// One-off maintenance script: resets `unmatched` tournaments back to
// `discovered` so the next `npm start` retries matching on them.
//
// Needed after a real bug fix to match-tournament.js (Aug 2026) — a slug-
// parsing bug and an unscoped fuzzy search meant a lot of GGST tournaments
// were marked `unmatched` incorrectly on the first live run. Those docs won't
// get retried on their own: matchAllDiscovered() retries `unmatched`
// tournaments only until 30 days after the event, so one that was never on
// start.gg isn't looked for forever. Older ones need this script.
//
// Usage:
//   node scripts/reset-unmatched.js                                # all 12 games
//   node scripts/reset-unmatched.js guilty-gear-strive              # just one
//   node scripts/reset-unmatched.js guilty-gear-strive under-night-in-birth-2
require('dotenv').config();

const db = require('../src/db/connection');
const Tournaments = require('../models/tournaments');
const { resolveGameSelection } = require('../src/config/select-games');

async function main() {
  const games = resolveGameSelection(process.argv.slice(2));
  const sourceGames = games.map((g) => g.displayName);

  await db.connect();

  const result = await Tournaments.updateMany(
    { SyncStatus: 'unmatched', SourceGame: { $in: sourceGames } },
    { $set: { SyncStatus: 'discovered' } }
  );

  const modified = result.modifiedCount != null ? result.modifiedCount : result.nModified;
  console.log(`[reset-unmatched] reset ${modified} tournament(s) for: ${sourceGames.join(', ')}`);

  await db.disconnect();
}

main().catch((err) => {
  console.error('[reset-unmatched] failed:', err);
  process.exitCode = 1;
});
