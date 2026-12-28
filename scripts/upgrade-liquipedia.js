// Replaces Liquipedia results with full start.gg results where the tournament
// links to start.gg. See src/startgg/upgrade-liquipedia.js for the rules.
//
// DRY RUN BY DEFAULT. Nothing is written unless you pass --commit.
//
//   node scripts/upgrade-liquipedia.js --game "Street Fighter 6" --limit 5
//   node scripts/upgrade-liquipedia.js --tournament <id> --commit
//   node scripts/upgrade-liquipedia.js --commit            # everything
//   node scripts/upgrade-liquipedia.js --tournament <id> --event <start.gg event id> --commit
//                                      # you checked it's the same event; skip the comparison
//
// --commit first saves each tournament's current rows to
// logs/upgrade-liquipedia-backup-<time>.json (one tournament per line). Don't run it alongside the weekly
// import: both share start.gg's 80 requests a minute.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('../src/db/connection');
const Tournaments = require('../models/tournaments');
const TournamentEntrant = require('../models/tournament-entrants');
const { planUpgrade, applyUpgrade, finishUpgrade } = require('../src/startgg/upgrade-liquipedia');
const { writeReviewLog } = require('../src/matching/link-players');

// start.gg videogame ids, looked up on start.gg (Dec 2026).
const VIDEOGAME_IDS = {
  'Street Fighter 6': 43868,
  'Tekken 8': 49783,
  'Guilty Gear -STRIVE-': 33945,
  'Granblue Fantasy Versus: Rising': 48548,
  '2XKO': 64423,
  'Fatal Fury: City of the Wolves': 73221,
  'Mortal Kombat 1': 48599,
  'Dragon Ball FighterZ': 287,
  'Under Night In-Birth II': 50203,
  'Avatar Legends': 114292,
  'Invincible VS': 108058,
  'MARVEL Tōkon: Fighting Souls': 107706,
};

function parseArgs(argv) {
  const a = { game: null, tournament: null, event: null, limit: 0, commit: false };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--game') a.game = argv[++i];
    else if (argv[i] === '--tournament') a.tournament = argv[++i];
    else if (argv[i] === '--event') a.event = Number(argv[++i]);
    else if (argv[i] === '--limit') a.limit = Number(argv[++i]);
    else if (argv[i] === '--commit') a.commit = true;
    else throw new Error(`unknown option ${argv[i]}`);
  }
  if (a.event !== null && (!a.tournament || !a.event)) throw new Error('--event needs a number and --tournament');
  return a;
}

async function main() {
  const args = parseArgs(process.argv);
  console.log(`=== Liquipedia -> start.gg (${args.commit ? 'COMMIT, WILL WRITE' : 'DRY RUN, no writes'}) ===`);
  await db.connect();

  const scope = {};
  if (args.game) scope.SourceGame = args.game;
  if (args.tournament) scope._id = args.tournament;

  const withLiquipediaRows = await TournamentEntrant.distinct('TournamentId', { Source: 'liquipedia' });
  const halfDone = await Tournaments.find({ ...scope, SyncStatus: 'synced', StartggEventId: { $ne: null }, _id: args.tournament ? { $in: withLiquipediaRows.filter((id) => String(id) === args.tournament) } : { $in: withLiquipediaRows } });
  for (const t of halfDone) {
    console.log(`FINISH   ${t.Name}: imported before, Liquipedia rows still there`);
    if (args.commit) await finishUpgrade(t);
  }

  const targets = await Tournaments.find({
    ...scope, SyncStatus: 'liquipedia-synced', LiquipediaStartggRef: { $nin: [null, ''] },
  }).sort({ EventDate: -1 }).limit(args.limit);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = path.join(__dirname, '..', 'logs', `upgrade-liquipedia-backup-${stamp}.json`);
  const totals = { replaced: 0, kept: 0, failed: 0 };
  for (const t of targets) {
    try {
      const plan = await planUpgrade(t, VIDEOGAME_IDS[t.SourceGame], { confirmedEventId: args.event });
      if (!plan.ok) {
        totals.kept += 1;
        console.log(`KEEP     ${t.LiquipediaPageTitle || t.Name}: ${plan.reason}`);
        continue;
      }
      const from = `${plan.rows.entrants.length} people / ${plan.rows.sets.length} matches`;
      if (!args.commit) {
        totals.replaced += 1;
        console.log(`WOULD    ${t.LiquipediaPageTitle || t.Name}: ${from} -> "${plan.eventName}", ${plan.expectedSets} matches (${Math.round(plan.overlap * 100)}% names match)`);
        continue;
      }
      fs.appendFileSync(backup, `${JSON.stringify({ tournament: t.toObject(), ...plan.rows })}\n`);
      const r = await applyUpgrade(t, plan);
      totals.replaced += 1;
      console.log(`REPLACED ${t.LiquipediaPageTitle || t.Name}: ${from} -> ${r.entrantCount} people / ${r.setCount} matches / ${r.standingCount} placements${r.carried.unplaced.length ? `; known players not found: ${r.carried.unplaced.join(', ')}` : ''}`);
    } catch (err) {
      totals.failed += 1;
      console.error(`FAILED   ${t.Name}: ${err.message} (left as it was)`);
    }
  }
  if (args.commit) writeReviewLog();
  console.log(`${args.commit ? 'replaced' : 'would replace'} ${totals.replaced}, kept ${totals.kept}, failed ${totals.failed}`);
  await db.disconnect();
  if (totals.failed) process.exitCode = 1;
}

main().catch((err) => { console.error(err); process.exit(1); });
