// One-off maintenance script: resets `unmatched` tournaments back to
// `discovered` so the next `npm start` retries matching on them.
//
// Needed after a real bug fix to match-tournament.js (Aug 2026) — a slug-
// parsing bug and an unscoped fuzzy search meant a lot of GGST tournaments
// were marked `unmatched` incorrectly on the first live run. Those docs won't
// get retried on their own: matchAllDiscovered() only queries
// `SyncStatus: 'discovered'`, so `unmatched` is currently a dead end without
// this script. (Worth considering whether Phase 2 should eventually retry
// `unmatched` docs automatically on some cadence — left as a manual step for
// now so a genuinely-unmatchable tournament, e.g. one that was never
// registered on start.gg, doesn't get silently re-attempted forever.)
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
