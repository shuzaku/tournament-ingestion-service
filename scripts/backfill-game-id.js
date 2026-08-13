// One-off retroactive fix for existing Tournaments docs.
//
// Root cause: discover.js used to look up a tournament's Games._id with an
// exact-match-only `Games.findOne({ Title: gameConfig.displayName })`, and
// only ever wrote that onto the doc when it was first inserted (never on
// later updates). For 6 of the 12 games, Fighters-Edge's Games.Title doesn't
// byte-for-byte match Liquipedia's title formatting (diacritics, colons,
// dashes), so that lookup silently returned null — leaving ~1,600+ synced/
// discovered tournaments with an empty Games array and no game reference at
// all. discover.js has since been fixed to use a fuzzier resolver
// (src/matching/resolve-game-doc.js) and to refresh the field on every pass,
// but that only helps documents Liquipedia discovery revisits. This script
// fixes everything already in the DB in one pass, without re-hitting
// Liquipedia or start.gg.
//
// What it does:
//   1. Loads every Games doc.
//   2. For each of the 12 configured games, resolves SourceGame -> Games._id
//      (exact match, then normalized match, then unambiguous substring match
//      — same logic discover.js now uses).
//   3. Sets GameId (new singular field) on every Tournaments doc whose
//      SourceGame matches a resolved game and doesn't already have the
//      correct GameId. Leaves the Games array alone by default (pass
//      --fix-games to also set Games: [GameId] wherever it's currently empty
//      — never overwrites a non-empty Games array, since a handful of
//      auto-ingested tournaments could plausibly have been hand-edited).
//
// Usage:
//   node scripts/backfill-game-id.js                 # dry run, prints the plan
//   node scripts/backfill-game-id.js --apply          # actually writes
//   node scripts/backfill-game-id.js --apply --fix-games
require('dotenv').config();

const db = require('../src/db/connection');
const Tournaments = require('../models/tournaments');
const Games = require('../models/games');
const { allGames } = require('../src/config/select-games');
const { resolveGameDoc, normalizeTitle } = require('../src/matching/resolve-game-doc');

const APPLY = process.argv.includes('--apply');
const FIX_GAMES = process.argv.includes('--fix-games');

async function main() {
  await db.connect();

  const allGameDocs = await Games.find({}, 'Title').lean();
  console.log(`[backfill] loaded ${allGameDocs.length} Games doc(s) from the database.\n`);

  // Resolve each configured game's SourceGame -> Games._id once.
  const resolutions = [];
  for (const gameConfig of allGames) {
    const match = await resolveGameDoc(gameConfig.displayName);
    resolutions.push({ gameConfig, match });

    if (!match) {
      const norm = normalizeTitle(gameConfig.displayName);
      const closest = allGameDocs
        .map((g) => ({ title: g.Title, n: normalizeTitle(g.Title) }))
        .filter((g) => g.n.includes(norm.split(' ')[0]) || norm.includes(g.n.split(' ')[0]))
        .slice(0, 5)
        .map((g) => g.title);
      console.log(
        `[backfill] NO MATCH for "${gameConfig.displayName}" (SourceGame). ` +
        (closest.length
          ? `Closest Games.Title candidate(s): ${closest.join(', ')}`
          : `No obviously-related Games.Title found — this game may not have a Games doc yet.`)
      );
    } else if (match.method !== 'exact') {
      console.log(
        `[backfill] "${gameConfig.displayName}" -> Games "${match.title}" via ${match.method} match ` +
        `(not exact — double check this is correct).`
      );
    } else {
      console.log(`[backfill] "${gameConfig.displayName}" -> Games "${match.title}" (exact match).`);
    }
  }

  console.log('');

  let totalMatched = 0;
  let totalUpdated = 0;
  let totalGamesArrayFixed = 0;
  let totalSkippedNoResolution = 0;

  for (const { gameConfig, match } of resolutions) {
    const tournaments = await Tournaments.find(
      { SourceGame: gameConfig.displayName },
      '_id GameId Games'
    ).lean();

    if (!match) {
      totalSkippedNoResolution += tournaments.length;
      if (tournaments.length) {
        console.log(
          `[backfill] skipping ${tournaments.length} tournament(s) for "${gameConfig.displayName}" — unresolved.`
        );
      }
      continue;
    }

    totalMatched += tournaments.length;

    const needsGameId = tournaments.filter(
      (t) => !t.GameId || String(t.GameId) !== String(match.id)
    );
    const needsGamesArray = tournaments.filter((t) => !t.Games || t.Games.length === 0);

    console.log(
      `[backfill] "${gameConfig.displayName}": ${tournaments.length} tournament(s), ` +
      `${needsGameId.length} need GameId set` +
      (FIX_GAMES ? `, ${needsGamesArray.length} have an empty Games[] to backfill` : '')
    );

    if (!APPLY) continue;

    if (needsGameId.length) {
      const res = await Tournaments.updateMany(
        { _id: { $in: needsGameId.map((t) => t._id) } },
        { $set: { GameId: match.id } }
      );
      totalUpdated += res.modifiedCount != null ? res.modifiedCount : res.nModified || 0;
    }

    if (FIX_GAMES && needsGamesArray.length) {
      const res = await Tournaments.updateMany(
        { _id: { $in: needsGamesArray.map((t) => t._id) } },
        { $set: { Games: [match.id] } }
      );
      totalGamesArrayFixed += res.modifiedCount != null ? res.modifiedCount : res.nModified || 0;
    }
  }

  console.log('');
  console.log(`[backfill] tournaments matched to a resolvable game: ${totalMatched}`);
  console.log(`[backfill] tournaments skipped (unresolved game): ${totalSkippedNoResolution}`);
  if (APPLY) {
    console.log(`[backfill] GameId set on: ${totalUpdated}`);
    if (FIX_GAMES) console.log(`[backfill] Games[] backfilled on: ${totalGamesArrayFixed}`);
  } else {
    console.log('[backfill] DRY RUN — no writes made. Re-run with --apply to write GameId' +
      (FIX_GAMES ? '' : ' (add --fix-games to also backfill empty Games[] arrays)') + '.');
  }

  await db.disconnect();
}

main().catch((err) => {
  console.error('[backfill] failed:', err);
  process.exitCode = 1;
});
