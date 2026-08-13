// Recovers entrants / sets / standings from Liquipedia for completed
// tournaments that have none, and (with --commit) writes them.
//
// DRY RUN BY DEFAULT. Nothing is written unless you pass --commit.
//
// Prerequisite: scripts/migrate-source-keys.js --commit must have run, or every
// insert past the first will fail on the old blanket-unique index.
//
// Usage:
//   node scripts/liquipedia-backfill.js --limit 1                  # dry run, 1 tournament
//   node scripts/liquipedia-backfill.js --tournament <id> --commit # one specific, for real
//   node scripts/liquipedia-backfill.js --limit 25 --commit
//   node scripts/liquipedia-backfill.js --commit                   # everything (~3h, serial)
//
// Runtime: Liquipedia is rate limited to 1 req/2s and this stays serial to
// respect that. Budget ~11s per tournament (avg 5.3 requests).
require('dotenv').config();

const db = require('../src/db/connection');
const Tournaments = require('../models/tournaments');
const TournamentEntrant = require('../models/tournament-entrants');
const TournamentSet = require('../models/tournament-sets');
const TournamentStanding = require('../models/tournament-standings');
const { syncFromLiquipedia } = require('../src/liquipedia/sync-liquipedia-bracket');
const { writeReviewLog } = require('../src/matching/link-players');

function parseArgs(argv) {
  const args = { limit: null, tier: null, tournament: null, commit: false, maxSubpages: 25, since: null, until: null };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--limit') args.limit = Number(argv[++i]);
    else if (a === '--tier') args.tier = Number(argv[++i]);
    else if (a === '--tournament') args.tournament = argv[++i];
    else if (a === '--commit') args.commit = true;
    else if (a === '--max-subpages') args.maxSubpages = Number(argv[++i]);
    // Recovery rate collapses on older events — a stratified sample found 0/12
    // with any bracket data across 2018-2021, versus 100% for 2026. Restricting
    // by date avoids thousands of Liquipedia requests that return nothing,
    // which their API terms specifically ask us not to do.
    else if (a === '--since') args.since = argv[++i];
    else if (a === '--until') args.until = argv[++i];
  }
  return args;
}

function todayUtc() {
  return new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
}

async function hasNoData(tournamentId) {
  const [e, s, st] = await Promise.all([
    TournamentEntrant.countDocuments({ TournamentId: tournamentId }),
    TournamentSet.countDocuments({ TournamentId: tournamentId }),
    TournamentStanding.countDocuments({ TournamentId: tournamentId }),
  ]);
  return e === 0 && s === 0 && st === 0;
}

async function selectTargets(args) {
  if (args.tournament) {
    const t = await Tournaments.findById(args.tournament);
    if (!t) throw new Error(`no tournament with _id ${args.tournament}`);
    return [t];
  }

  const query = {
    EventDate: { $ne: null, $lt: todayUtc() },
    LiquipediaUrl: { $nin: [null, ''] },
  };
  if (args.tier != null) query.Tier = args.tier;
  if (args.since) query.EventDate.$gte = new Date(`${args.since}T00:00:00.000Z`);
  if (args.until) query.EventDate.$lt = new Date(`${args.until}T00:00:00.000Z`);

  const candidates = await Tournaments.find(query).sort({ EventDate: -1 });

  const targets = [];
  for (const t of candidates) {
    if (await hasNoData(t._id)) targets.push(t);
    if (args.limit && targets.length >= args.limit) break;
  }
  return targets;
}

async function main() {
  const args = parseArgs(process.argv);

  console.log(`=== Liquipedia backfill (${args.commit ? 'COMMIT — WILL WRITE' : 'DRY RUN — no writes'}) ===\n`);
  await db.connect();

  if (args.commit) {
    // Guard against running before the index migration: the old blanket-unique
    // index makes the second Liquipedia row for a tournament collide on
    // (TournamentId, null), which would fail mid-write.
    const setIndexes = (await TournamentSet.collection.indexes()).map((i) => i.name);
    if (setIndexes.includes('TournamentId_1_StartggSetId_1')) {
      console.error('REFUSING TO WRITE: the pre-migration index TournamentId_1_StartggSetId_1 is still present.');
      console.error('Run:  node scripts/migrate-source-keys.js --commit');
      await db.disconnect();
      process.exit(1);
    }
  }

  const targets = await selectTargets(args);
  console.log(`targets: ${targets.length}\n`);

  const totals = { entrants: 0, sets: 0, standings: 0, linked: 0, requests: 0, failed: 0, empty: 0 };

  for (let i = 0; i < targets.length; i += 1) {
    const t = targets[i];
    process.stdout.write(`[${i + 1}/${targets.length}] ${String(t.Name).slice(0, 44).padEnd(44)} `);

    let r;
    try {
      r = await syncFromLiquipedia(t, { commit: args.commit, maxSubpages: args.maxSubpages });
    } catch (e) {
      console.log(`EXCEPTION: ${e.message}`);
      totals.failed += 1;
      continue;
    }

    totals.requests += r.requests || 0;

    if (!r.ok) {
      console.log(`FAILED: ${r.error}`);
      totals.failed += 1;
      continue;
    }
    if (r.error) {
      console.log(`skipped: ${r.error}`);
      totals.empty += 1;
      continue;
    }

    if (args.commit) {
      totals.entrants += r.wroteEntrants;
      totals.sets += r.wroteSets;
      totals.standings += r.wroteStandings;
      totals.linked += r.linkedPlayers;
      console.log(`wrote entrants=${String(r.wroteEntrants).padStart(3)} sets=${String(r.wroteSets).padStart(3)} standings=${String(r.wroteStandings).padStart(3)} (linked ${r.linkedPlayers})`);
    } else {
      totals.entrants += r.entrants;
      totals.sets += r.sets;
      totals.standings += r.standings;
      console.log(`would write entrants=${String(r.entrants).padStart(3)} sets=${String(r.sets).padStart(3)} standings=${String(r.standings).padStart(3)}`);
    }
  }

  console.log('\n=== TOTALS ===');
  console.log(`tournaments processed: ${targets.length}  (failed ${totals.failed}, nothing-to-write ${totals.empty})`);
  console.log(`entrants:  ${totals.entrants}${args.commit ? `  (${totals.linked} linked to a Player)` : ''}`);
  console.log(`sets:      ${totals.sets}`);
  console.log(`standings: ${totals.standings}`);
  console.log(`liquipedia requests: ${totals.requests}`);

  if (args.commit) {
    const logPath = writeReviewLog();
    if (logPath) console.log(`\nunmatched entrants for review: ${logPath}`);
  } else {
    console.log('\nDry run — nothing written. Re-run with --commit to apply.');
  }

  await db.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
