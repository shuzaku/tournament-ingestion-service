// Merges genuinely duplicated tournament records.
//
// Two conventions coexist in this database:
//   * CURATED records  - one per real-world event, often multi-game
//                        (Games: [13]), carrying Image/Tier/BracketUrl and the
//                        tournament-matches video clips.
//   * INGESTED records - one per GAME per event ("Combo Breaker/2025/CotW"),
//                        carrying entrants/sets/standings.
//
// They share a Name, so they look like duplicates. Usually they are NOT: 2,100
// of 3,936 tournaments have a Liquipedia page ending in a game code, and
// merging "Combo Breaker 2025" (13 games, 688 clips) into its Fatal Fury child
// would destroy the parent event.
//
// A pair only qualifies as a true duplicate when the curated record names
// EXACTLY ONE game and that game matches the ingested record's GameId. A
// curated record with an empty Games array proves nothing and is skipped for
// manual review — Combo Breaker 2026 has no Games set but is plainly multi-game.
//
// Merge direction: KEEP THE CURATED RECORD. It holds the video clips and the
// hand-set Tier (the ingested twin frequently has a wrong one, e.g. T3 for a
// major). All child rows are repointed onto it, the ingest-only fields are
// copied across, and the ingested record is deleted.
//
// season-power-rankings.TournamentsAttended is a COUNT, not a list of ids, so
// nothing there needs rewriting — verified against live data.
//
// Usage:
//   node scripts/merge-duplicate-tournaments.js            # dry run
//   node scripts/merge-duplicate-tournaments.js --commit
require('dotenv').config();

const db = require('../src/db/connection');
const { mongoose } = require('../src/db/connection');
const Tournaments = require('../models/tournaments');
const TournamentEntrant = require('../models/tournament-entrants');
const TournamentSet = require('../models/tournament-sets');
const TournamentStanding = require('../models/tournament-standings');

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Fields the ingested record knows about and the curated one usually doesn't.
const INGEST_FIELDS = [
  'LiquipediaUrl', 'LiquipediaPageTitle', 'SourceGame', 'GameId',
  'StartggId', 'StartggEventId', 'StartggSlug', 'SyncStatus',
  'EntrantCount', 'PrizePool', 'EndDate',
];

async function findPairs() {
  const conn = mongoose.connection.db;
  const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);

  const rows = await conn.collection('tournaments').aggregate([
    { $match: { EventDate: { $ne: null, $lt: today } } },
    { $lookup: { from: 'tournament-standings', localField: '_id', foreignField: 'TournamentId', as: 'st' } },
    { $lookup: { from: 'tournament-sets', localField: '_id', foreignField: 'TournamentId', as: 'se' } },
    { $lookup: { from: 'tournament-entrants', localField: '_id', foreignField: 'TournamentId', as: 'en' } },
    { $lookup: { from: 'tournament-matches', localField: '_id', foreignField: 'TournamentId', as: 'vids' } },
    { $project: { Name: 1, EventDate: 1, Games: 1, GameId: 1, Tier: 1, LiquipediaPageTitle: 1, SourceGame: 1,
      nSt: { $size: '$st' }, nSe: { $size: '$se' }, nEn: { $size: '$en' }, nVid: { $size: '$vids' } } },
  ], { allowDiskUse: true }).toArray();

  const empty = rows.filter((r) => r.nSt === 0 && r.nSe === 0 && r.nEn === 0);
  const full = rows.filter((r) => !(r.nSt === 0 && r.nSe === 0 && r.nEn === 0));
  const byName = new Map();
  full.forEach((f) => { const k = norm(f.Name); if (!byName.has(k)) byName.set(k, []); byName.get(k).push(f); });

  const merge = [];
  const review = [];

  empty.forEach((curated) => {
    const candidates = byName.get(norm(curated.Name));
    if (!candidates) return;
    const ingested = candidates.find((f) => Math.abs(new Date(f.EventDate) - new Date(curated.EventDate)) <= 7 * 864e5);
    if (!ingested) return;

    const games = curated.Games || [];
    if (games.length === 1 && ingested.GameId && String(games[0]) === String(ingested.GameId)) {
      merge.push({ curated, ingested });
    } else {
      review.push({ curated, ingested, why: games.length === 0 ? 'curated record has no Games set' : `curated names ${games.length} games` });
    }
  });

  return { merge, review };
}

async function main() {
  const commit = process.argv.includes('--commit');
  console.log(`=== merge duplicate tournaments (${commit ? 'COMMIT' : 'DRY RUN'}) ===\n`);
  await db.connect();

  const { merge, review } = await findPairs();

  console.log(`SAFE TO MERGE (curated names exactly 1 game, matching the ingested record): ${merge.length}`);
  merge.forEach(({ curated, ingested }) => {
    console.log(`  "${String(curated.Name).slice(0, 38)}"`);
    console.log(`     KEEP   ${curated._id}  videos=${curated.nVid} tier=${curated.Tier}`);
    console.log(`     MERGE  ${ingested._id}  ${ingested.LiquipediaPageTitle || '(no page)'}  ${ingested.nEn}e/${ingested.nSe}s/${ingested.nSt}st videos=${ingested.nVid}`);
  });

  console.log(`\nSKIPPED — needs a human decision: ${review.length}`);
  review.slice(0, 30).forEach(({ curated, ingested, why }) => {
    console.log(`  "${String(curated.Name).slice(0, 36).padEnd(36)}" ${why}  vs ${ingested.LiquipediaPageTitle || '(no page)'} [${ingested.SourceGame || '?'}]`);
  });

  if (!commit) {
    console.log('\nDry run — nothing changed. Re-run with --commit to merge the safe set.');
    await db.disconnect();
    return;
  }

  console.log('\n--- merging ---');
  const totals = { videos: 0, entrants: 0, sets: 0, standings: 0, deleted: 0 };

  for (const { curated, ingested } of merge) {
    const conn = mongoose.connection.db;

    // Snapshot the record being destroyed, so the log is the audit trail.
    const doomed = await Tournaments.findById(ingested._id).lean();
    console.log(`\n"${curated.Name}"  deleting ${ingested._id}`);
    console.log(`   snapshot: ${JSON.stringify(doomed)}`);

    const [v, e, s, st] = await Promise.all([
      conn.collection('tournament-matches').updateMany({ TournamentId: ingested._id }, { $set: { TournamentId: curated._id } }),
      TournamentEntrant.updateMany({ TournamentId: ingested._id }, { $set: { TournamentId: curated._id } }),
      TournamentSet.updateMany({ TournamentId: ingested._id }, { $set: { TournamentId: curated._id } }),
      TournamentStanding.updateMany({ TournamentId: ingested._id }, { $set: { TournamentId: curated._id } }),
    ]);

    totals.videos += v.modifiedCount || 0;
    totals.entrants += e.modifiedCount || 0;
    totals.sets += s.modifiedCount || 0;
    totals.standings += st.modifiedCount || 0;

    // Carry across what only the ingested record knew, without clobbering
    // curated values that are already set (Tier especially — the ingested
    // twin's tier is often wrong).
    //
    // "Is the field missing?" MUST be judged against the raw stored document.
    // A mongoose doc has schema defaults applied, so an absent SyncStatus reads
    // back as 'discovered' and would look present — which silently skipped the
    // copy and left merged tournaments marked 'discovered' instead of 'synced'.
    const rawKeep = await conn.collection('tournaments').findOne({ _id: curated._id });
    const keep = await Tournaments.findById(curated._id);
    INGEST_FIELDS.forEach((f) => {
      const missing = rawKeep[f] == null || rawKeep[f] === '';
      if (doomed[f] != null && missing) keep[f] = doomed[f];
    });
    await keep.save();

    await Tournaments.deleteOne({ _id: ingested._id });
    totals.deleted += 1;
    console.log(`   moved: ${v.modifiedCount} videos, ${e.modifiedCount} entrants, ${s.modifiedCount} sets, ${st.modifiedCount} standings`);
  }

  console.log('\n=== TOTALS ===');
  console.log(`merged pairs:      ${totals.deleted}`);
  console.log(`videos repointed:  ${totals.videos}`);
  console.log(`entrants:          ${totals.entrants}`);
  console.log(`sets:              ${totals.sets}`);
  console.log(`standings:         ${totals.standings}`);

  await db.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
