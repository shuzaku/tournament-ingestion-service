// Entry point — runs the full Liquipedia -> start.gg -> Mongo pipeline once
// and exits. Designed to be invoked from daily-job.bat (see
// TOURNAMENT_INGESTION_PLAN.md Phase 4) alongside the existing Channel
// Scrapper / player-cleanup-service jobs, rather than running as its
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
const { syncedTooEarlyFilter } = require('./startgg/completion');
const { writeReviewLog, resetReviewQueue } = require('./matching/link-players');
const { resolveGameDoc } = require('./matching/resolve-game-doc');
const { planSeparations, applySeparations } = require('./matching/separate-shared-pages');
const { planRelinks, applyRelinks } = require('./matching/relink-from-videos');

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

// GitHub stops the weekly job after 350 minutes, and the rankings update only
// runs if this finishes by itself. So stop starting new tournaments well before
// that; the ones left over keep their status and are picked up next run.
const TIME_LIMIT_MIN = parseInt(process.env.TIME_LIMIT_MIN, 10) || 300;

// Resolves each game's cached start.gg videogame id off the Games collection.
//
// This used to match on Games.Title === displayName, which silently missed any
// game whose stored title isn't byte-identical to config/games.js — measured
// live, 9 of 12: "FATAL FURY: City of the Wolves" vs "Fatal Fury: City of the
// Wolves", "Guilty Gear Strive" vs "Guilty Gear -STRIVE-", "Dragonball
// FighterZ", "Marvel Tokon", "UNDERNIGHT IN-BIRTH II [Sys:Celes]", and so on.
// Those games re-resolved their id from start.gg on every single run, and
// resolveAll's write-back (which matched the same way) updated nothing — so
// they could never populate the cache either.
//
// resolve-game-doc.js already exists for exactly this problem; its header
// documents the earlier incident where the same mismatch silently skipped 6 of
// the 12 games. Use it rather than matching on Title again.
async function loadCachedVideogameIds(games) {
  for (const g of games) {
    const doc = await resolveGameDoc(g.displayName);
    if (!doc) {
      console.warn(`[app] no Games document resolves for "${g.displayName}" — its videogame id can't be cached`);
      continue;
    }
    const full = await Games.findById(doc.id, 'StartggVideogameId').lean();
    if (full && full.StartggVideogameId != null) {
      g.startggVideogameId = full.StartggVideogameId;
    }
    if (doc.method !== 'exact') {
      console.log(`[app] "${g.displayName}" resolved to Games title "${doc.title}" via ${doc.method} match`);
    }
  }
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
      // $not/$gte, not $lt: tournaments that failed before the counter existed
      // have no SyncErrorCount, and $lt never matches a missing field.
      { SyncStatus: 'error', SyncErrorCount: { $not: { $gte: MAX_SYNC_RETRIES } } },
      syncedTooEarlyFilter(), // pulled before the event was over, so its results are missing
    ],
  });
  let synced = 0;
  let waiting = 0;
  let failed = 0;
  let gaveUp = 0;
  let leftOver = 0;
  for (const [i, doc] of toSync.entries()) {
    if (Date.now() - startedAt > TIME_LIMIT_MIN * 60000) {
      leftOver = toSync.length - i;
      console.warn(`[app] stopping after ${TIME_LIMIT_MIN} min — ${leftOver} tournament(s) left for the next run`);
      break;
    }
    const isRetry = doc.SyncStatus === 'error';
    try {
      const result = await syncBracket(doc);
      doc.SyncErrorCount = 0;
      doc.SyncError = undefined;
      await doc.save();
      console.log(
        `[app] synced "${doc.Name}"${isRetry ? ' (retry)' : ''}: ${result.entrantCount} entrants, ` +
        `${result.standingCount} standings, ${result.setCount} sets` +
        `${result.removedEntrants ? `, removed ${result.removedEntrants} withdrawn` : ''}` +
        `${result.final ? '' : ' — not finished yet, will sync again next run'}`
      );
      if (result.final) synced += 1;
      else waiting += 1;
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

  // Phase 4 — the import links new accounts by name, so strangers can land on
  // the page of someone with the same one. The import itself is done by now, so
  // a problem here or in phase 5 mustn't fail the run.
  try {
    console.log('[app] Phase 4: separating players who share a name');
    const plan = await planSeparations();
    const { count } = await applySeparations(plan);
    [...plan.strangers, ...plan.elsewhere].forEach((r) => {
      console.log(`[app] took account ${r.account.id} (${r.account.entrants.length} result(s)) off ${r.player.Name} (${r.player._id})${r.targetName ? `, moved to ${r.targetName}` : ''}: ${r.reason}`);
    });
    console.log(`[app] changed ${count} result(s) — see scripts/separate-shared-pages.js`);
  } catch (err) {
    console.error('[app] could not separate players who share a name:', err);
  }

  // Phase 5 — link earlier entrants whose player page was made since.
  try {
    console.log('[app] Phase 5: linking entrants seen in match videos');
    const { links, held } = await planRelinks();
    await applyRelinks(links);
    links.forEach((l) => console.log(`[app] linked entrant ${l.entrant._id} "${l.entrant.RawName}" to ${l.playerName} (${l.playerId})`));
    console.log(`[app] linked ${links.length} entrant(s), held back ${held.length} — list them with scripts/relink-from-videos.js`);
  } catch (err) {
    console.error('[app] could not link entrants from videos:', err);
  }

  const elapsedMin = ((Date.now() - startedAt) / 60000).toFixed(1);
  console.log(
    `[app] done in ${elapsedMin} min — synced ${synced}, not finished yet ${waiting}, failed ${failed}` +
    (leftOver > 0 ? `, left for next run ${leftOver}` : '') +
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
