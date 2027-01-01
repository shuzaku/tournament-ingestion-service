// Takes strangers who share a name off each other's player pages. The weekly
// import does this too.
//
//   node scripts/separate-shared-pages.js                 # list them, change nothing
//   node scripts/separate-shared-pages.js --apply         # save
//   node scripts/separate-shared-pages.js --undo <logs/separated-entrants-….json>
require('dotenv').config({ quiet: true });
const db = require('../src/db/connection');
const { planSeparations, applySeparations, undoSeparations } = require('../src/matching/separate-shared-pages');

function print(title, rows) {
  const results = rows.reduce((sum, r) => sum + r.account.entrants.length, 0);
  console.log(`\n${title}: ${rows.length} accounts, ${results} results, ${new Set(rows.map((r) => String(r.player._id))).size} pages`);
  [...rows].sort((a, b) => b.account.entrants.length - a.account.entrants.length).forEach((r) => {
    console.log(`  ${r.player.Name}: account ${r.account.id}, ${r.account.entrants.length} result(s)${r.targetName ? ` -> ${r.targetName}` : ''} [${r.reason}]`);
  });
}

async function main() {
  await db.connect();
  const undo = process.argv.indexOf('--undo');
  if (undo !== -1) {
    console.log(`put back ${await undoSeparations(process.argv[undo + 1])} result(s)`);
    return;
  }
  const plan = await planSeparations();
  print('Would take off the page', plan.strangers);
  print('Would move to their own page', plan.elsewhere);
  print('Left alone, may be the same person', plan.unsure);
  console.log(`\nLeft alone, no clear owner: ${plan.noOwner.length} pages`);
  if (!process.argv.includes('--apply')) {
    console.log('\nNothing was changed. Add --apply to save.');
    return;
  }
  const { count, file } = await applySeparations(plan);
  console.log(`\nChanged ${count} result(s). To undo: --undo ${file}`);
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => db.disconnect());
