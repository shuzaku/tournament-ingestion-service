// Moves video clips from legacy multi-game tournament records onto the
// per-game records, for events whose NAMES DON'T MATCH.
//
// redistribute-clips-to-game-records.js pairs a parent with its per-game
// children by identical Name. That misses events the curated record calls
// something else — "Evo US 2026" vs "Evolution Championship Series 2026",
// "BAM 2026" vs "Battle Arena Melbourne 16". This script takes an explicit
// alias table instead, then still matches each clip on GameId.
//
// Target selection = alias pattern + event date within a window + GameId equal
// to the clip's GameId. All three must agree, so:
//   * "Evo Japan 2026" (May 01) resolves to the "…: Japan 2026" records
//     (Apr 30), not the June "Evolution Championship Series 2026" ones;
//   * "Fatal Fury Esports World Cup 2026" resolves to the CotW record and not
//     the SF6/T8 ones sharing that name, because the GameId differs;
//   * the anchored pattern keeps "… Last Chance Qualifier" out, despite it
//     falling inside the date window.
//
// Clips for a game with no per-game record stay on the source record.
// Only tournament-matches rows are touched. Nothing is deleted.
//
// Usage:
//   node scripts/remap-clips-by-alias.js            # dry run
//   node scripts/remap-clips-by-alias.js --commit
require('dotenv').config();

const db = require('../src/db/connection');
const { mongoose } = require('../src/db/connection');

const DAY = 864e5;

// source record Name -> the per-game records that should own its clips.
const ALIASES = [
  { source: 'Street Fighter 6 - Esports World Cup 2026', target: /^Esports World Cup 2026$/i, days: 7 },
  { source: 'Evo US 2026', target: /^Evolution Championship Series 2026$/i, days: 7 },
  { source: 'Evo Japan 2026', target: /^Evolution Championship Series: Japan 2026$/i, days: 7 },
  { source: 'BAM 2026', target: /^Battle Arena Melbourne 16$/i, days: 7 },
  { source: 'Fatal Fury Esports World Cup 2026', target: /^Esports World Cup 2026$/i, days: 7 },
];

async function main() {
  const commit = process.argv.includes('--commit');
  console.log(`=== remap clips by alias (${commit ? 'COMMIT' : 'DRY RUN'}) ===\n`);
  await db.connect();
  const conn = mongoose.connection.db;

  const games = await conn.collection('games').find({}, { projection: { Title: 1 } }).toArray();
  const gname = new Map(games.map((g) => [String(g._id), g.Title]));

  let moved = 0;
  let stayed = 0;

  for (const alias of ALIASES) {
    const source = await conn.collection('tournaments').findOne({ Name: alias.source });
    if (!source) { console.log(`SKIP "${alias.source}" — no such tournament`); continue; }

    const targets = (await conn.collection('tournaments')
      .find({ Name: { $regex: alias.target }, GameId: { $ne: null } })
      .project({ Name: 1, EventDate: 1, GameId: 1, LiquipediaPageTitle: 1 }).toArray())
      .filter((t) => Math.abs(new Date(t.EventDate) - new Date(source.EventDate)) <= alias.days * DAY);

    // Two records for the same game inside the window would be ambiguous.
    const byGame = new Map();
    targets.forEach((t) => {
      const k = String(t.GameId);
      if (byGame.has(k)) byGame.set(k, null);
      else byGame.set(k, t);
    });

    const clips = await conn.collection('tournament-matches')
      .find({ TournamentId: source._id }, { projection: { GameId: 1 } }).toArray();

    console.log(`"${alias.source}" (${String(source.EventDate).slice(4, 15)})  ${clips.length} clips`);
    console.log(`   -> ${targets.length} per-game record(s) matching ${alias.target} within ${alias.days}d`);

    const perGame = {};
    clips.forEach((c) => { const k = String(c.GameId || 'none'); (perGame[k] = perGame[k] || []).push(c._id); });

    for (const [gameId, ids] of Object.entries(perGame)) {
      const target = byGame.get(gameId);
      const label = gname.get(gameId) || gameId;
      if (!target) {
        stayed += ids.length;
        console.log(`      stays: ${String(label).slice(0, 32).padEnd(32)} ${String(ids.length).padStart(3)} clip(s) — no per-game record`);
        continue;
      }
      console.log(`      move:  ${String(label).slice(0, 32).padEnd(32)} ${String(ids.length).padStart(3)} clip(s) -> ${target.LiquipediaPageTitle || target._id}`);
      if (commit) {
        const res = await conn.collection('tournament-matches')
          .updateMany({ _id: { $in: ids } }, { $set: { TournamentId: target._id } });
        const n = res.modifiedCount != null ? res.modifiedCount : res.result && res.result.nModified;
        if (n !== ids.length) console.log(`         WARNING: expected ${ids.length}, driver reported ${n}`);
      }
      moved += ids.length;
    }
    console.log('');
  }

  console.log('=== TOTALS ===');
  console.log(`clips ${commit ? 'moved' : 'to move'}: ${moved}`);
  console.log(`clips staying on source records: ${stayed}`);
  if (!commit) console.log('\nDry run — nothing changed. Re-run with --commit.');

  await db.disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
