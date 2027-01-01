// Links bracket entrants to player pages that were made after the bracket was
// imported, when one of the event's videos proves who they are. The weekly
// import does this too.
//
//   node scripts/relink-from-videos.js                    # list them, change nothing
//   node scripts/relink-from-videos.js --apply            # save them
//   node scripts/relink-from-videos.js --undo <logs/relinked-entrants-….json>
require('dotenv').config({ quiet: true });
const db = require('../src/db/connection');
const Tournaments = require('../models/tournaments');
const { planRelinks, applyRelinks, undoRelinks } = require('../src/matching/relink-from-videos');

async function print(title, rows) {
  console.log(`\n${title}: ${rows.length}`);
  const events = await Tournaments.find({ _id: { $in: rows.map((r) => r.entrant.TournamentId) } }, 'Name SourceGame EventDate').sort({ EventDate: -1 }).lean();
  for (const event of events) {
    const day = event.EventDate ? new Date(event.EventDate).toISOString().slice(0, 10) : 'no date';
    console.log(`\n${event.Name} (${[event.SourceGame, day].filter(Boolean).join(', ')})`);
    rows.filter((r) => String(r.entrant.TournamentId) === String(event._id)).forEach((r) => {
      console.log(`  ${r.entrant.RawName} -> ${r.playerName} [${r.method}]${r.reason ? ` — ${r.reason}` : ''}`);
    });
  }
}

async function main() {
  await db.connect();
  const undo = process.argv.indexOf('--undo');
  if (undo !== -1) {
    console.log(`unlinked ${await undoRelinks(process.argv[undo + 1])} entrant(s) again`);
    return;
  }
  const { links, held } = await planRelinks();
  await print('Would link', links);
  await print('Held back for a person to check', held);
  if (process.argv.includes('--apply')) console.log(`\nSaved. To undo: --undo ${await applyRelinks(links)}`);
  else console.log('\nNothing was changed. Add --apply to save the links.');
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => db.disconnect());
