// One-time index migration so Liquipedia-sourced rows can be stored alongside
// start.gg ones in tournament-entrants / tournament-sets.
//
// The problem: both collections carry a plain compound UNIQUE index
// (TournamentId, StartggXId). A missing field indexes as null, so the moment
// StartggXId became optional, the *second* Liquipedia row for a tournament
// would collide with the first on (TournamentId, null).
//
// The fix: make each rule PARTIAL, scoped to the rows it applies to.
//   (TournamentId, StartggXId)          where StartggXId exists  -> start.gg rows
//   (TournamentId, Source, SourceKey)   where SourceKey exists   -> everything keyed by source
//
// Deliberately does NOT backfill Source/SourceKey onto the ~964k existing
// start.gg documents: they keep their StartggXId, stay covered by the first
// index, and are simply excluded from the second. A mass update of that size
// buys nothing here.
//
// Safe to re-run — every step checks current state first.
//
// Usage:
//   node scripts/migrate-source-keys.js             # dry run, shows the plan
//   node scripts/migrate-source-keys.js --commit    # apply
require('dotenv').config();

const db = require('../src/db/connection');
const { mongoose } = require('../src/db/connection');

const PLAN = [
  {
    collection: 'tournament-entrants',
    dropIndex: 'TournamentId_1_StartggEntrantId_1',
    create: [
      {
        name: 'tent_tid_startgg_uniq',
        key: { TournamentId: 1, StartggEntrantId: 1 },
        options: { unique: true, partialFilterExpression: { StartggEntrantId: { $exists: true } } },
      },
      {
        name: 'tent_tid_source_key_uniq',
        key: { TournamentId: 1, Source: 1, SourceKey: 1 },
        options: { unique: true, partialFilterExpression: { SourceKey: { $exists: true } } },
      },
    ],
  },
  {
    collection: 'tournament-sets',
    dropIndex: 'TournamentId_1_StartggSetId_1',
    create: [
      {
        name: 'tsets_tid_startgg_uniq',
        key: { TournamentId: 1, StartggSetId: 1 },
        options: { unique: true, partialFilterExpression: { StartggSetId: { $exists: true } } },
      },
      {
        name: 'tsets_tid_source_key_uniq',
        key: { TournamentId: 1, Source: 1, SourceKey: 1 },
        options: { unique: true, partialFilterExpression: { SourceKey: { $exists: true } } },
      },
    ],
  },
];

async function main() {
  const commit = process.argv.includes('--commit');
  console.log(`=== source-key index migration (${commit ? 'COMMIT' : 'DRY RUN'}) ===\n`);

  await db.connect();
  const conn = mongoose.connection.db;

  for (const step of PLAN) {
    const col = conn.collection(step.collection);
    const count = await col.countDocuments();
    const existing = await col.indexes();
    const names = existing.map((i) => i.name);

    console.log(`--- ${step.collection} (${count.toLocaleString()} docs) ---`);

    // 1. Create the replacement indexes first, so uniqueness is never
    //    completely unenforced during the swap.
    for (const idx of step.create) {
      if (names.includes(idx.name)) {
        console.log(`  = ${idx.name} already exists`);
        continue;
      }
      console.log(`  + create ${idx.name} ${JSON.stringify(idx.key)} partial=${JSON.stringify(idx.options.partialFilterExpression)}`);
      if (commit) {
        await col.createIndex(idx.key, { ...idx.options, name: idx.name, background: true });
        console.log('    done');
      }
    }

    // 2. Only then drop the old blanket-unique index.
    if (names.includes(step.dropIndex)) {
      console.log(`  - drop ${step.dropIndex} (superseded by the partial index above)`);
      if (commit) {
        await col.dropIndex(step.dropIndex);
        console.log('    done');
      }
    } else {
      console.log(`  = ${step.dropIndex} already gone`);
    }

    if (commit) {
      const after = (await col.indexes()).map((i) => `${i.name}${i.unique ? ' UNIQUE' : ''}${i.partialFilterExpression ? ' partial' : ''}`);
      console.log(`  now: ${after.join(', ')}`);
    }
    console.log('');
  }

  if (!commit) {
    console.log('Dry run — nothing changed. Re-run with --commit to apply.');
  } else {
    console.log('Migration complete.');
  }

  await db.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
