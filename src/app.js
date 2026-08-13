// Entry point — runs the full Liquipedia -> start.gg -> Mongo pipeline once
// and exits. Designed to be invoked from daily-job.bat (see
// TOURNAMENT_INGESTION_PLAN.md Phase 4) alongside the existing Channel
// Scrapper / delete-unused-player-service jobs, rather than running as its
// own long-lived daemon — matches how the rest of MicroServices/ is scheduled
// (Windows Task Scheduler, not an in-process cron).
//
// Supports an optional list of game keys as CLI args to run the full pipeline
// for a subset of games instead of all 12 — recommended for a first real run
// so you can check match/enrichment quality on one game before spending the
// start.gg rate-limit budget on all of them:
//
//   npm start                                   # all 12 games
//   npm start -- guilty-gear-strive              # just one
//   npm start -- guilty-gear-strive under-night-in-birth-2
//
// (the `--` tells npm to forward the following args to the script instead of
// treating them as npm's own flags)
require('dotenv').config();

const db = require('./db/connection');
const { resolveGameSelection } = require('./config/select-games');
const Games = require('../models/games');
const Tournaments = require('../models/tournaments');
const { resolveAll } = require('./startgg/resolve-videogame-ids');
const { discoverAll } = require('./liquipedia/discover');
const { matchAllDiscovered } = require('./startgg/match-tournament');
const { syncBracket } = require('./startgg/fetch-bracket');
const { writeReviewLog, resetReviewQueue } = require('./matching/link-players');

process.on('uncaughtException', (err) => console.error('Uncaught Exception:', err));
process.on('unhandledRejection', (reason) => console.error('Unhandled Rejection:', reason));

// Phase 3 used to only ever pick up SyncStatus: 'matched' tournaments, so a
// transient failure (rate limit, timeout, flaky GraphQL response) left a
// tournament permanently stuck at SyncStatus: 'error' — nothing retried it
// again without a manual `npm run reset-sync`. Now 'error' tournaments are
// retried automatically too, up to this many attempts, so they don't need a
// human to notice and intervene for an ordinary transient failure. A
// tournament that's broken for good (e.g. its start.gg event got deleted)
// will keep failing and eventually stop being retried rather than eating
// rate-limit budget forever.
const MAX_SYNC_RETRIES = parseInt(process.env.SYNC_MAX_RETRIES, 10) || 3;

async function loadCachedVideogameIds(games) {
  const gameDocs = await Games.find({ Title: { $in: games.map((g) => g.displayName) } }, 'Title StartggVideogameId').lean();
  const byTitle = new Map(gameDocs.map((g) => [g.Title, g.StartggVideogameId]));

  games.forEach((g) => {
    const cached = byTitle.get(g.displayName);
    if (cached != null) g.startggVideogameId = cached;
  });
}

async function run(games) {
  const startedAt = Date.now();
  resetReviewQueue();

  await db.connect();

  console.log(`[app] running full pipeline for: ${games.map((g) => g.displayName).join(', ')}`);

  // Phase 0 — resolve any videogame IDs not already cached on the Games collection.
  await loadCachedVideogameIds(games);
  const unresolved = games.filter((g) => g.startggVideogameId == null);
  if (unresolved.length > 0) {
    console.log(`[app] resolving start.gg videogame IDs for ${unresolved.length} game(s) not yet cached ...`);
    await resolveAll(unresolved);
  }

  // Phase 1 — discovery.
  console.log('[app] Phase 1: Liquipedia discovery');
  await discoverAll(games);

  // Phase 2 — matching.
  console.log('[app] Phase 2: start.gg matching');
  const gameConfigsByDisplayName = new Map(games.map((g) => [g.displayName, g]));
  const matchResults = await matchAllDiscovered(gameConfigsByDisplayName);
  console.log(`[app] matched ${matchResults.matched}, unmatched ${matchResults.unmatched}`);

  // Phase 3 — bracket enrichment for every matched (not yet synced) tournament,
  // plus any previously-errored tournament that hasn't exhausted its retries
  // yet, scoped to the selected games (same reasoning as
  // matchAllDiscovered's scoping). syncBracket()'s three write steps
  // (entrants/standings/sets) are all idempotent upserts, so re-running it on
  // a tournament that partially synced before failing is safe — it just
  // fills in whatever didn't make it the first time.
  console.log('[app] Phase 3: bracket enrichment');
  const toSync = await Tournaments.find({
    SourceGame: { $in: games.map((g) => g.displayName) },
    $or: [
      { SyncStatus: 'matched' },
      { SyncStatus: 'error', SyncErrorCount: { $lt: MAX_SYNC_RETRIES } },
    ],
  });
  let synced = 0;
  let failed = 0;
  let gaveUp = 0;
  for (const doc of toSync) {
    const isRetry = doc.SyncStatus === 'error';
    try {
      const result = await syncBracket(doc);
      doc.SyncErrorCount = 0;
      doc.SyncError = undefined;
      await doc.save();
      console.log(
        `[app] synced "${doc.Name}"${isRetry ? ' (retry)' : ''}: ${result.entrantCount} entrants, ` +
        `${result.standingCount} standings, ${result.setCount} sets`
      );
      synced += 1;
    } catch (err) {
      doc.SyncStatus = 'error';
      doc.SyncError = err.message;
      doc.SyncErrorCount = (doc.SyncErrorCount || 0) + 1;
      await doc.save();

      if (doc.SyncErrorCount >= MAX_SYNC_RETRIES) {
        console.error(
          `[app] "${doc.Name}" failed sync attempt ${doc.SyncErrorCount}/${MAX_SYNC_RETRIES} — giving up ` +
          `(will need a manual \`npm run reset-sync\` to try again):`, err.message
        );
        gaveUp += 1;
      } else {
        console.error(
          `[app] "${doc.Name}" failed sync attempt ${doc.SyncErrorCount}/${MAX_SYNC_RETRIES} — will retry ` +
          `next run:`, err.message
        );
      }
      failed += 1;
    }
  }

  writeReviewLog();

  const elapsedMin = ((Date.now() - startedAt) / 60000).toFixed(1);
  console.log(
    `[app] done in ${elapsedMin} min — synced ${synced}, failed ${failed}` +
    (gaveUp > 0 ? ` (${gaveUp} gave up after ${MAX_SYNC_RETRIES} attempts — needs a manual look)` : '')
  );

  await db.disconnect();
}

if (require.main === module) {
  const games = resolveGameSelection(process.argv.slice(2));
  run(games).catch((err) => {
    console.error('[app] pipeline failed:', err);
    process.exitCode = 1;
  });
}

module.exports = { run };
