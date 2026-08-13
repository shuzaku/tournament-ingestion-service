// DRY RUN ONLY — measures how much entrant/set/standing data we could recover
// from Liquipedia for tournaments that currently have none. Writes nothing to
// the database; the only output is a console report plus a JSON file.
//
// Why a pilot first: the three tournaments we probed by hand all had full
// brackets on subpages, but three is not a sample. This measures the real
// recovery rate across tiers/games/years before anyone changes the
// tournament-sets / tournament-entrants schemas (both currently require a
// start.gg id, so Liquipedia-sourced rows cannot be inserted as-is).
//
// Usage:
//   node scripts/liquipedia-bracket-pilot.js                  # 25 tournaments, spread
//   node scripts/liquipedia-bracket-pilot.js --limit 10
//   node scripts/liquipedia-bracket-pilot.js --tier 1
//   node scripts/liquipedia-bracket-pilot.js --page "Capcom Cup/12"   # single page, no DB
//   node scripts/liquipedia-bracket-pilot.js --out report.json
//
// Runtime: every Liquipedia request is rate limited to 1 req/2s, and a
// tournament costs roughly 1 + 1 + (subpages) requests. Budget ~15-20s each.
require('dotenv').config();

const fs = require('fs');
const path = require('path');

const db = require('../src/db/connection');
const Tournaments = require('../models/tournaments');
const TournamentEntrant = require('../models/tournament-entrants');
const TournamentSet = require('../models/tournament-sets');
const TournamentStanding = require('../models/tournament-standings');
const { linkEntrantToPlayer } = require('../src/matching/link-players');
const {
  collectFromLiquipedia,
  toDbShape,
  urlToPageTitle,
} = require('../src/liquipedia/fetch-liquipedia-bracket');

function parseArgs(argv) {
  const args = { limit: 25, tier: null, page: null, out: null, maxSubpages: 25 };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--limit') args.limit = Number(argv[++i]);
    else if (a === '--tier') args.tier = Number(argv[++i]);
    else if (a === '--page') args.page = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--max-subpages') args.maxSubpages = Number(argv[++i]);
  }
  return args;
}

function todayUtc() {
  return new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
}

// The same population the audit found: completed, and with zero rows in all
// three collections.
async function findEmptyCompletedTournaments({ limit, tier }) {
  const query = {
    EventDate: { $ne: null, $lt: todayUtc() },
    LiquipediaUrl: { $nin: [null, ''] },
  };
  if (tier != null) query.Tier = tier;

  const candidates = await Tournaments.find(query, 'Name EventDate Tier LiquipediaUrl LiquipediaPageTitle SourceGame EntrantCount')
    .sort({ EventDate: -1 })
    .lean();

  const empty = [];
  for (const t of candidates) {
    const [e, s, st] = await Promise.all([
      TournamentEntrant.countDocuments({ TournamentId: t._id }),
      TournamentSet.countDocuments({ TournamentId: t._id }),
      TournamentStanding.countDocuments({ TournamentId: t._id }),
    ]);
    if (e === 0 && s === 0 && st === 0) empty.push(t);
    if (empty.length >= limit * 6) break; // enough to spread across, cheap enough to scan
  }
  return empty;
}

// Spread the sample across years and tiers rather than taking the newest N,
// which would all be the same recent ingestion batch.
function spreadSample(list, limit) {
  if (list.length <= limit) return list;
  const step = list.length / limit;
  const out = [];
  for (let i = 0; i < limit; i += 1) out.push(list[Math.floor(i * step)]);
  return out;
}

function pct(n, d) {
  return d === 0 ? '0%' : `${Math.round((n / d) * 100)}%`;
}

async function runOne(t, maxSubpages) {
  const pageTitle = t.LiquipediaPageTitle || urlToPageTitle(t.LiquipediaUrl);
  if (!pageTitle) {
    return { name: t.Name, error: 'could not derive a Liquipedia page title' };
  }

  const collected = await collectFromLiquipedia(pageTitle, { maxSubpages });
  if (collected.error) {
    return { name: t.Name, pageTitle, requests: collected.requests, error: collected.error };
  }

  const shaped = toDbShape(collected);

  const namedStandings = shaped.standings.filter((s) => s.RawName).length;
  const setsWithBothSides = shaped.sets.filter((s) => s.Entrant1Key && s.Entrant2Key).length;
  const setsWithScore = shaped.sets.filter((s) => s.Entrant1Score != null && s.Entrant2Score != null).length;

  return {
    _id: String(t._id),
    name: t.Name,
    pageTitle,
    eventDate: t.EventDate ? new Date(t.EventDate).toISOString().slice(0, 10) : null,
    tier: t.Tier,
    game: t.SourceGame,
    dbEntrantCount: t.EntrantCount,
    requests: collected.requests,
    pagesScanned: collected.pagesScanned.length,
    pagesFailed: collected.pagesFailed,
    entrants: shaped.entrants.length,
    entrantsFromBracket: shaped.entrants.filter((e) => e.FromBracket).length,
    entrantsFromParticipantTable: shaped.entrants.filter((e) => e.FromParticipantTable).length,
    sets: shaped.sets.length,
    setsWithBothSides,
    setsWithScore,
    standings: shaped.standings.length,
    standingsNamed: namedStandings,
    standingsNeedingDerivation: shaped.standings.length - namedStandings,
    sample: {
      entrants: shaped.entrants.slice(0, 5).map((e) => e.RawName),
      sets: shaped.sets.slice(0, 3).map((s) => ({
        round: s.RoundText,
        phase: s.PhaseName,
        p1: s.Entrant1Key,
        p2: s.Entrant2Key,
        score: `${s.Entrant1Score}-${s.Entrant2Score}`,
      })),
      standings: shaped.standings.slice(0, 4).map((s) => ({ place: s.Placement, name: s.RawName, prize: s.PrizeAmount })),
    },
    _shaped: shaped,
  };
}

// How many of the recovered entrant names map onto existing Player docs.
// Read-only: linkEntrantToPlayer only reads the player cache.
async function measurePlayerMatching(results) {
  const names = new Set();
  results.forEach((r) => {
    if (r._shaped) r._shaped.entrants.forEach((e) => names.add(e.RawName));
  });

  let matched = 0;
  const unmatchedSample = [];
  for (const name of names) {
    const link = await linkEntrantToPlayer(name);
    if (link.playerId) matched += 1;
    else if (unmatchedSample.length < 15) unmatchedSample.push(name);
  }
  return { total: names.size, matched, unmatchedSample };
}

async function main() {
  const args = parseArgs(process.argv);
  console.log('=== Liquipedia bracket recovery — DRY RUN (no writes) ===\n');

  // Single-page mode needs no DB at all.
  if (args.page) {
    const collected = await collectFromLiquipedia(args.page, { maxSubpages: args.maxSubpages });
    if (collected.error) { console.log('ERROR:', collected.error); return; }
    const shaped = toDbShape(collected);
    console.log(`page: ${args.page}`);
    console.log(`requests: ${collected.requests}  pages scanned: ${collected.pagesScanned.length}`);
    console.log(`entrants: ${shaped.entrants.length}  sets: ${shaped.sets.length}  standings: ${shaped.standings.length}`);
    console.log('\nfirst sets:', JSON.stringify(shaped.sets.slice(0, 3), null, 1));
    console.log('\nfirst standings:', JSON.stringify(shaped.standings.slice(0, 5), null, 1));
    return;
  }

  await db.connect();

  console.log('Finding completed tournaments with no entrants/sets/standings...');
  const pool = await findEmptyCompletedTournaments({ limit: args.limit, tier: args.tier });
  const sample = spreadSample(pool, args.limit);
  console.log(`  candidate pool: ${pool.length}, sampling ${sample.length}\n`);

  const estSeconds = sample.length * 8 * 2;
  console.log(`Estimated runtime: ~${Math.round(estSeconds / 60)} min (1 req / 2s, serial)\n`);

  const results = [];
  for (let i = 0; i < sample.length; i += 1) {
    const t = sample[i];
    process.stdout.write(`[${i + 1}/${sample.length}] ${String(t.Name).slice(0, 46).padEnd(46)} `);
    const r = await runOne(t, args.maxSubpages);
    results.push(r);
    if (r.error) console.log(`ERROR: ${r.error}`);
    else console.log(`entrants=${String(r.entrants).padStart(3)} sets=${String(r.sets).padStart(3)} standings=${String(r.standings).padStart(3)} (${r.pagesScanned}p/${r.requests}req)`);
  }

  // ── Report ────────────────────────────────────────────────────────────
  const ok = results.filter((r) => !r.error);
  const withSets = ok.filter((r) => r.sets > 0);
  const withStandings = ok.filter((r) => r.standings > 0);
  const withEntrants = ok.filter((r) => r.entrants > 0);
  const fullyUseful = ok.filter((r) => r.sets > 0 && r.entrants > 0);

  console.log('\n=== RESULTS ===');
  console.log(`sampled:                 ${results.length}`);
  console.log(`fetched without error:   ${ok.length}  (${pct(ok.length, results.length)})`);
  console.log(`yielded any sets:        ${withSets.length}  (${pct(withSets.length, results.length)})`);
  console.log(`yielded any entrants:    ${withEntrants.length}  (${pct(withEntrants.length, results.length)})`);
  console.log(`yielded any standings:   ${withStandings.length}  (${pct(withStandings.length, results.length)})`);
  console.log(`sets + entrants (usable):${fullyUseful.length}  (${pct(fullyUseful.length, results.length)})`);

  const totals = ok.reduce((a, r) => ({
    entrants: a.entrants + r.entrants,
    sets: a.sets + r.sets,
    setsWithScore: a.setsWithScore + r.setsWithScore,
    setsBothSides: a.setsBothSides + r.setsWithBothSides,
    standings: a.standings + r.standings,
    standingsNamed: a.standingsNamed + r.standingsNamed,
    requests: a.requests + r.requests,
  }), { entrants: 0, sets: 0, setsWithScore: 0, setsBothSides: 0, standings: 0, standingsNamed: 0, requests: 0 });

  console.log('\nrecovered rows (totals across the sample):');
  console.log(`  entrants:  ${totals.entrants}`);
  console.log(`  sets:      ${totals.sets}  (${totals.setsBothSides} with both sides named, ${totals.setsWithScore} with a scoreline)`);
  console.log(`  standings: ${totals.standings}  (${totals.standingsNamed} named inline, ${totals.standings - totals.standingsNamed} need bracket derivation)`);
  console.log(`  requests:  ${totals.requests}  (avg ${(totals.requests / Math.max(1, ok.length)).toFixed(1)} per tournament)`);

  const avgReq = totals.requests / Math.max(1, ok.length);
  console.log(`\nextrapolated to all 1,017 with a Liquipedia URL:`);
  console.log(`  ~${Math.round(avgReq * 1017).toLocaleString()} requests -> ~${(avgReq * 1017 * 2 / 3600).toFixed(1)} h serial at 1 req/2s`);

  console.log('\nmeasuring player-name matching against existing Players...');
  const matching = await measurePlayerMatching(ok);
  console.log(`  distinct entrant names: ${matching.total}`);
  console.log(`  matched to a Player:    ${matching.matched} (${pct(matching.matched, matching.total)})`);
  console.log(`  unmatched sample:       ${matching.unmatchedSample.join(', ')}`);

  const failures = results.filter((r) => r.error);
  if (failures.length) {
    console.log('\nfailures:');
    failures.forEach((f) => console.log(`  ${f.name}: ${f.error}`));
  }

  const zeroSets = ok.filter((r) => r.sets === 0);
  if (zeroSets.length) {
    console.log('\nfetched but no sets found (inspect these — parser gap or genuinely no bracket):');
    zeroSets.forEach((r) => console.log(`  ${r.pageTitle}  (pages scanned: ${r.pagesScanned})`));
  }

  const outPath = args.out || path.join(__dirname, '..', 'logs', `liquipedia-pilot-${Date.now()}.json`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), args, results, matching }, null, 2));
  console.log(`\nfull report: ${outPath}`);

  await db.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
