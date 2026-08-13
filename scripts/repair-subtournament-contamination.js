// Repairs tournaments that absorbed a sub-tournament's brackets.
//
// The bug: collectFromLiquipedia listed subpages with
// `list=allpages&apprefix=<page>/`, which returns EVERY descendant — including
// pages belonging to a separate tournament record, most commonly a Last Chance
// Qualifier nested under its main event. Those sets got written twice: once
// (correctly) under the qualifier, and again under the main event.
//
// Measured before the fix: 31 of 501 backfilled tournaments, 3,330 sets. Some
// held ONLY their sub-tournament's data (e.g. Road to EVO 2024 T8 APAC, 105/105).
//
// Fixed in fetch-liquipedia-bracket.js via `excludePrefixes`. This script
// cleans up what the buggy run already wrote: it drops the Liquipedia-sourced
// rows for each affected tournament and re-syncs it with the fix in place.
//
// start.gg-sourced rows are never touched — every delete is scoped to
// Source: 'liquipedia'.
//
// Usage:
//   node scripts/repair-subtournament-contamination.js            # dry run
//   node scripts/repair-subtournament-contamination.js --commit
require('dotenv').config();

const db = require('../src/db/connection');
const Tournaments = require('../models/tournaments');
const TournamentEntrant = require('../models/tournament-entrants');
const TournamentSet = require('../models/tournament-sets');
const TournamentStanding = require('../models/tournament-standings');
const { syncFromLiquipedia } = require('../src/liquipedia/sync-liquipedia-bracket');

async function findAffected() {
  const all = await Tournaments.find(
    { LiquipediaPageTitle: { $nin: [null, ''] } },
    'Name LiquipediaPageTitle SyncStatus'
  ).lean();
  const titles = all.map((t) => t.LiquipediaPageTitle);
  const backfilled = all.filter((t) => t.SyncStatus === 'liquipedia-synced');

  const affected = [];
  for (const t of backfilled) {
    const children = titles.filter(
      (x) => x !== t.LiquipediaPageTitle && x.startsWith(`${t.LiquipediaPageTitle}/`)
    );

    const sets = await TournamentSet.find({ TournamentId: t._id, Source: 'liquipedia' }, 'SourceKey').lean();
    const bad = children.length
      ? sets.filter((s) => children.some((c) => String(s.SourceKey || '').startsWith(c)))
      : [];

    if (bad.length) {
      affected.push({ tournament: t, children, badSets: bad.length, totalSets: sets.length, reason: 'contaminated' });
      continue;
    }

    // A tournament marked liquipedia-synced but holding no rows at all was
    // wiped by an interrupted repair (the old delete-then-resync ordering).
    // Contamination detection can't see these — no sets left to inspect — so
    // match on the empty state directly and re-sync them.
    if (sets.length === 0) {
      const [ents, stands] = await Promise.all([
        TournamentEntrant.countDocuments({ TournamentId: t._id, Source: 'liquipedia' }),
        TournamentStanding.countDocuments({ TournamentId: t._id }),
      ]);
      if (ents === 0 && stands === 0) {
        affected.push({ tournament: t, children, badSets: 0, totalSets: 0, reason: 'wiped by an interrupted run' });
      }
    }
  }
  return affected;
}

async function main() {
  const commit = process.argv.includes('--commit');
  console.log(`=== repair sub-tournament contamination (${commit ? 'COMMIT' : 'DRY RUN'}) ===\n`);
  await db.connect();

  const affected = await findAffected();
  console.log(`affected tournaments: ${affected.length}`);
  console.log(`contaminated sets:    ${affected.reduce((a, x) => a + x.badSets, 0)}\n`);

  if (!commit) {
    affected.forEach((a) => {
      console.log(`  ${a.tournament.LiquipediaPageTitle}`);
      console.log(`     ${a.badSets}/${a.totalSets} sets from: ${a.children.join(', ')}`);
    });
    console.log('\nDry run — nothing changed. Re-run with --commit to repair.');
    await db.disconnect();
    return;
  }

  let repaired = 0;
  const totals = { entrants: 0, sets: 0, standings: 0 };

  for (let i = 0; i < affected.length; i += 1) {
    const { tournament } = affected[i];
    process.stdout.write(`[${i + 1}/${affected.length}] ${String(tournament.Name).slice(0, 40).padEnd(40)} `);

    const doc = await Tournaments.findById(tournament._id);

    // purgeFirst clears the old rows inside syncFromLiquipedia, after the crawl
    // succeeds — so a network failure can no longer leave a tournament empty.
    // Wrapped per-tournament so one failure doesn't abort the whole run.
    let r;
    try {
      r = await syncFromLiquipedia(doc, { commit: true, maxSubpages: 25, purgeFirst: true });
    } catch (e) {
      console.log(`EXCEPTION (data left intact): ${e.message}`);
      continue;
    }
    if (!r.ok) { console.log(`FAILED: ${r.error}`); continue; }
    if (r.error) { console.log(`re-synced empty: ${r.error}`); repaired += 1; continue; }

    totals.entrants += r.wroteEntrants;
    totals.sets += r.wroteSets;
    totals.standings += r.wroteStandings;
    repaired += 1;
    console.log(`entrants=${String(r.wroteEntrants).padStart(4)} sets=${String(r.wroteSets).padStart(4)} standings=${String(r.wroteStandings).padStart(3)}`);
  }

  console.log('\n=== TOTALS AFTER REPAIR ===');
  console.log(`repaired:  ${repaired}/${affected.length}`);
  console.log(`entrants:  ${totals.entrants}`);
  console.log(`sets:      ${totals.sets}`);
  console.log(`standings: ${totals.standings}`);

  await db.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
