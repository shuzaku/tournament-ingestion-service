// Validates derive-placements.js against ground truth, WITHOUT touching the DB.
//
// Ground truth = placements Liquipedia names inline in the prize pool. For those
// tournaments we can derive placements from the bracket and check whether the
// derivation agrees. Anywhere it disagrees on 1st or 2nd, the derivation is
// wrong and must not be trusted.
//
// Usage:
//   node scripts/validate-placement-derivation.js
//   node scripts/validate-placement-derivation.js --page "Capcom Cup/12"
require('dotenv').config();

const { collectFromLiquipedia, toDbShape } = require('../src/liquipedia/fetch-liquipedia-bracket');
const { derivePlacements, mergePlacements } = require('../src/liquipedia/derive-placements');

// Mix of formats: single-elim finals, double-elim with an LCQ that also ends in
// one match, group-stage-only, and several with inline-named prize pools.
const PAGES = [
  'Capcom Cup/12',
  'Tekken World Tour Finals/2025',
  'Capcom Pro Tour/2026/World Warrior/Europe/UK-Ireland/4',
  'Capcom Pro Tour/2026/World Warrior/Asia/China/2',
  'BeePro Cup/2025/T8',
  'South East Asia Major/2025/T8',
  'Pakistan Tekken League/2026/Stage 2',
  'Topanga Championship/7',
];

async function run(page) {
  const collected = await collectFromLiquipedia(page, { maxSubpages: 12 });
  if (collected.error) return { page, error: collected.error };

  const shaped = toDbShape(collected);
  const { placements, meta } = derivePlacements(shaped.sets);
  const merged = mergePlacements(shaped.standings, placements);

  const namedTruth = shaped.standings.filter((s) => s.EntrantKey);
  const truthByEntrant = new Map(namedTruth.map((s) => [s.EntrantKey, s.Placement]));

  // Compare only where both sides have an opinion.
  let agree = 0;
  let disagree = 0;
  const conflicts = [];
  placements.forEach((d) => {
    if (!truthByEntrant.has(d.EntrantKey)) return;
    if (truthByEntrant.get(d.EntrantKey) === d.Placement) agree += 1;
    else {
      disagree += 1;
      conflicts.push(`${d.EntrantKey}: derived #${d.Placement} vs prize-pool #${truthByEntrant.get(d.EntrantKey)}`);
    }
  });

  const champ = placements.find((p) => p.Placement === 1);
  const second = placements.find((p) => p.Placement === 2);

  return {
    page,
    finalsPhase: meta.finalsPhase,
    reason: meta.reason,
    format: meta.format,
    sets: shaped.sets.length,
    truthNamed: namedTruth.length,
    derived: placements.length,
    champion: champ ? champ.EntrantKey : null,
    runnerUp: second ? second.EntrantKey : null,
    agree,
    disagree,
    conflicts,
    before: shaped.standings.filter((s) => s.EntrantKey).length,
    after: merged.length,
    hasFirstBefore: shaped.standings.some((s) => s.EntrantKey && s.Placement === 1),
    hasFirstAfter: merged.some((s) => s.Placement === 1),
  };
}

async function main() {
  const idx = process.argv.indexOf('--page');
  const pages = idx !== -1 ? [process.argv[idx + 1]] : PAGES;

  console.log('=== placement derivation validation (no DB, no writes) ===\n');

  const results = [];
  for (const p of pages) {
    process.stdout.write(`${p.slice(0, 52).padEnd(52)} `);
    let r;
    try { r = await run(p); } catch (e) { r = { page: p, error: e.message }; }
    results.push(r);

    if (r.error) { console.log(`ERROR ${r.error}`); continue; }
    console.log(
      `champ=${String(r.champion || '-').slice(0, 16).padEnd(16)} ` +
      `derived=${String(r.derived).padStart(2)} ` +
      `agree=${r.agree} disagree=${r.disagree} ` +
      `[${r.format || r.reason}]`
    );
  }

  const ok = results.filter((r) => !r.error);
  const totalAgree = ok.reduce((a, r) => a + r.agree, 0);
  const totalDisagree = ok.reduce((a, r) => a + r.disagree, 0);
  const gainedFirst = ok.filter((r) => !r.hasFirstBefore && r.hasFirstAfter).length;

  console.log('\n=== SUMMARY ===');
  console.log(`pages:                       ${ok.length}`);
  console.log(`derivation produced a champ: ${ok.filter((r) => r.champion).length}`);
  console.log(`refused (ambiguous/no data): ${ok.filter((r) => !r.champion).length}`);
  console.log(`gained a 1st place:          ${gainedFirst}`);
  console.log(`agreements with prize pool:  ${totalAgree}`);
  console.log(`DISAGREEMENTS:               ${totalDisagree}`);

  const withConflicts = ok.filter((r) => r.conflicts.length);
  if (withConflicts.length) {
    console.log('\nconflicts (these decide whether this is trustworthy):');
    withConflicts.forEach((r) => {
      console.log(`  ${r.page}`);
      r.conflicts.slice(0, 8).forEach((c) => console.log(`     ${c}`));
    });
  }

  console.log('\nper-page detail:');
  ok.forEach((r) => {
    console.log(`  ${r.page}`);
    console.log(`     finals phase: ${r.finalsPhase || '(none)'} — ${r.reason}`);
    console.log(`     format: ${r.format || 'n/a'} | sets: ${r.sets}`);
    console.log(`     champion: ${r.champion || '-'}   runner-up: ${r.runnerUp || '-'}`);
    console.log(`     standings named before: ${r.before} -> after merge: ${r.after}  (had #1: ${r.hasFirstBefore} -> ${r.hasFirstAfter})`);
  });
}

main().catch((e) => { console.error(e); process.exit(1); });
