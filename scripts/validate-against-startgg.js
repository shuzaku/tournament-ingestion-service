// The real test of derive-placements.js: take tournaments that ALREADY have
// start.gg standings, derive placements independently from Liquipedia's bracket
// wikitext, and see whether the two agree.
//
// This is the validation the wikitext-only check couldn't provide — pages that
// leave placements nameless are exactly the ones with no inline ground truth,
// so the only independent source is the start.gg data already in the DB.
//
// Read-only. Writes nothing.
//
// Usage:
//   node scripts/validate-against-startgg.js --limit 20
//   node scripts/validate-against-startgg.js --limit 40 --since 2024-01-01
require('dotenv').config();

const db = require('../src/db/connection');
const Tournaments = require('../models/tournaments');
const TournamentEntrant = require('../models/tournament-entrants');
const TournamentStanding = require('../models/tournament-standings');
const { collectFromLiquipedia, toDbShape, urlToPageTitle } = require('../src/liquipedia/fetch-liquipedia-bracket');
const { derivePlacements } = require('../src/liquipedia/derive-placements');

function parseArgs(argv) {
  const a = { limit: 20, since: null };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--limit') a.limit = Number(argv[++i]);
    else if (argv[i] === '--since') a.since = argv[++i];
  }
  return a;
}

// Liquipedia and start.gg spell tags differently often enough that a raw
// compare would manufacture disagreements. Strip sponsor prefixes and
// punctuation before matching, and report unmatched names separately from
// genuine placement conflicts.
function norm(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/^\s*(team\s+)/, '')
    .replace(/^[^|]*\|\s*/, '')       // "SPONSOR | Tag"
    .replace(/[^a-z0-9]/g, '')
    .trim();
}

async function main() {
  const args = parseArgs(process.argv);
  console.log('=== derive-placements vs start.gg standings (read-only) ===\n');
  await db.connect();

  // Select by what we actually need — a recorded 1st place — rather than by
  // SyncStatus. Plenty of 'synced' tournaments have entrants but no standings,
  // and sorting those by date first yielded zero comparable candidates.
  const firstPlaceIds = await TournamentStanding.distinct('TournamentId', { Placement: 1 });

  const q = {
    _id: { $in: firstPlaceIds },
    LiquipediaUrl: { $nin: [null, ''] },
    EventDate: { $ne: null },
  };
  if (args.since) q.EventDate = { $ne: null, $gte: new Date(`${args.since}T00:00:00.000Z`) };

  const pool = await Tournaments.find(q, 'Name EventDate LiquipediaUrl LiquipediaPageTitle')
    .sort({ EventDate: -1 })
    .lean();

  // Spread the sample across the pool rather than taking the newest N, so the
  // result reflects the date range we'd actually backfill.
  const targets = [];
  const step = Math.max(1, Math.floor(pool.length / args.limit));
  for (let i = 0; i < pool.length && targets.length < args.limit; i += step) targets.push(pool[i]);

  console.log(`tournaments with start.gg standings + a Liquipedia page: ${targets.length}\n`);

  const tally = { champMatch: 0, champMismatch: 0, champUnmatchedName: 0, noDerivation: 0,
                  secondMatch: 0, secondMismatch: 0, allAgree: 0, allDisagree: 0 };
  const mismatches = [];

  for (let i = 0; i < targets.length; i += 1) {
    const t = targets[i];
    const page = t.LiquipediaPageTitle || urlToPageTitle(t.LiquipediaUrl);
    process.stdout.write(`[${i + 1}/${targets.length}] ${String(t.Name).slice(0, 40).padEnd(40)} `);

    // ground truth from start.gg
    const truth = await TournamentStanding.find({ TournamentId: t._id }).lean();
    const entrantIds = [...new Set(truth.map((s) => String(s.EntrantId)))];
    const entrants = await TournamentEntrant.find({ _id: { $in: entrantIds } }, 'RawName').lean();
    const nameById = new Map(entrants.map((e) => [String(e._id), e.RawName]));
    const truthByName = new Map();
    truth.forEach((s) => {
      const n = norm(nameById.get(String(s.EntrantId)));
      if (n && !truthByName.has(n)) truthByName.set(n, s.Placement);
    });

    let derived;
    try {
      const c = await collectFromLiquipedia(page, { maxSubpages: 12 });
      if (c.error) { console.log(`skip (${c.error})`); tally.noDerivation += 1; continue; }
      derived = derivePlacements(toDbShape(c).sets);
    } catch (e) { console.log(`ERROR ${e.message}`); tally.noDerivation += 1; continue; }

    if (!derived.placements.length) { console.log('no derivation'); tally.noDerivation += 1; continue; }

    const check = (place) => {
      const d = derived.placements.find((p) => p.Placement === place);
      if (!d) return 'none';
      const actual = truthByName.get(norm(d.EntrantKey));
      if (actual == null) return 'unmatched-name';
      return actual === place ? 'match' : `mismatch(startgg=#${actual})`;
    };

    const c1 = check(1);
    const c2 = check(2);
    if (c1 === 'match') tally.champMatch += 1;
    else if (c1 === 'unmatched-name') tally.champUnmatchedName += 1;
    else if (c1.startsWith('mismatch')) {
      tally.champMismatch += 1;
      const d = derived.placements.find((p) => p.Placement === 1);
      const startggFirst = truth.find((s) => s.Placement === 1);
      mismatches.push(`${t.Name}: derived champ "${d.EntrantKey}" but start.gg #1 is "${nameById.get(String(startggFirst && startggFirst.EntrantId))}" (${c1})`);
    }
    if (c2 === 'match') tally.secondMatch += 1;
    else if (c2.startsWith('mismatch')) tally.secondMismatch += 1;

    // agreement across every derived placement we can map
    let ok = 0; let bad = 0;
    derived.placements.forEach((p) => {
      const actual = truthByName.get(norm(p.EntrantKey));
      if (actual == null) return;
      if (actual === p.Placement) ok += 1; else bad += 1;
    });
    tally.allAgree += ok; tally.allDisagree += bad;

    console.log(`1st=${c1.padEnd(20)} 2nd=${c2.padEnd(20)} all:${ok}ok/${bad}bad  [${derived.meta.format || derived.meta.reason}]`);
  }

  const decided = tally.champMatch + tally.champMismatch;
  console.log('\n=== RESULTS ===');
  console.log(`champion correct:            ${tally.champMatch}`);
  console.log(`champion WRONG:              ${tally.champMismatch}`);
  console.log(`champion name unmatched:     ${tally.champUnmatchedName}  (can't compare — tag spelling differs)`);
  console.log(`no derivation produced:      ${tally.noDerivation}`);
  console.log(`--> champion accuracy where comparable: ${decided ? Math.round((tally.champMatch / decided) * 100) : 0}%  (${tally.champMatch}/${decided})`);
  console.log(`runner-up correct/wrong:     ${tally.secondMatch}/${tally.secondMismatch}`);
  console.log(`all derived placements:      ${tally.allAgree} agree, ${tally.allDisagree} disagree`);

  if (mismatches.length) {
    console.log('\nWRONG CHAMPIONS (each one is a reason not to ship this):');
    mismatches.forEach((m) => console.log(`  ${m}`));
  }

  await db.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
