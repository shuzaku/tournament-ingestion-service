// One-off maintenance script: resets tournaments back to `discovered` so the
// next `npm start` re-matches (and re-syncs) them from scratch.
//
// Broader than reset-unmatched.js: also resets `matched` and `synced` docs,
// not just `unmatched` ones. Needed because Phase 2/3 never revisit a
// tournament once it has a status past `discovered` — so a tournament that
// got matched to the *wrong* start.gg event under an earlier, buggier
// version of match-tournament.js (e.g. the pre-date-window fuzzy search, or
// before the `smashgg=` legacy field fallback was added) will silently stay
// wrong forever unless something resets it. Two real fixes to
// match-tournament.js/normalize.js during initial GGST testing (Aug 2026)
// each invalidated some already-`matched`/`synced` docs from the run before,
// which is why this exists as the general-purpose version of
// reset-unmatched.js.
//
// Usage:
//   node scripts/reset-sync.js                                  # all 12 games, every non-'discovered' status
//   node scripts/reset-sync.js guilty-gear-strive                # just one game
//   node scripts/reset-sync.js --from=matched,synced guilty-gear-strive   # only specific statuses
require('dotenv').config();

const db = require('../src/db/connection');
const Tournaments = require('../models/tournaments');
const { resolveGameSelection } = require('../src/config/select-games');

const ALL_RESETTABLE_STATUSES = ['matched', 'unmatched', 'synced', 'error'];

function parseArgs(argv) {
  let statuses = ALL_RESETTABLE_STATUSES;
  const gameArgs = [];

  argv.forEach((arg) => {
    if (arg.startsWith('--from=')) {
      statuses = arg
        .slice('--from='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      gameArgs.push(arg);
    }
  });

  return { statuses, gameArgs };
}

async function main() {
  const { statuses, gameArgs } = parseArgs(process.argv.slice(2));

  const invalid = statuses.filter((s) => !ALL_RESETTABLE_STATUSES.includes(s));
  if (invalid.length > 0) {
    console.error(`Invalid --from status(es): ${invalid.join(', ')}\nValid: ${ALL_RESETTABLE_STATUSES.join(', ')}`);
    process.exit(1);
  }

  const games = resolveGameSelection(gameArgs);
  const sourceGames = games.map((g) => g.displayName);

  await db.connect();

  const result = await Tournaments.updateMany(
    { SyncStatus: { $in: statuses }, SourceGame: { $in: sourceGames } },
    { $set: { SyncStatus: 'discovered', SyncErrorCount: 0 }, $unset: { SyncError: '' } }
  );

  const modified = result.modifiedCount != null ? result.modifiedCount : result.nModified;
  console.log(
    `[reset-sync] reset ${modified} tournament(s) from [${statuses.join(', ')}] back to 'discovered' for: ${sourceGames.join(', ')}`
  );
  console.log('[reset-sync] note: this does NOT delete previously-synced entrants/sets/standings documents — a re-sync will upsert over them by StartggEntrantId/StartggSetId, but stale rows from a wrong prior match could remain. Spot-check after re-running if you\'re unsure.');

  await db.disconnect();
}

main().catch((err) => {
  console.error('[reset-sync] failed:', err);
  process.exitCode = 1;
});
