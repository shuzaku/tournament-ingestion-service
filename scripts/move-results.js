// Moves single results to the right player page, or takes them off, as decided
// by hand in a file. Brackets, scores and placements stay as they are.
//
//   node scripts/move-results.js <decisions.json>           # show the changes, save nothing
//   node scripts/move-results.js <decisions.json> --apply   # save
//   node scripts/move-results.js --undo <logs/moved-results-….json>
//
// The file is a list of { entrantId, from, to, not, method }; see
// src/matching/plan-moved-results.js. One problem stops the whole list.
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const db = require('../src/db/connection');
const TournamentEntrant = require('../models/tournament-entrants');
const Players = require('../models/players');
const Tournaments = require('../models/tournaments');
const { planMovedResults } = require('../src/matching/plan-moved-results');
const { save, undoSeparations } = require('../src/matching/separate-shared-pages');

async function main() {
  await db.connect();
  const undo = process.argv.indexOf('--undo');
  if (undo !== -1) {
    console.log(`put back ${await undoSeparations(process.argv[undo + 1])} result(s)`);
    return;
  }
  if (!process.argv[2] || process.argv[2].startsWith('--')) throw new Error('which decisions file?');
  const decisions = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const events = await TournamentEntrant.distinct('TournamentId', { _id: { $in: decisions.map((d) => d.entrantId) } });
  const [entrants, players, tournaments] = await Promise.all([
    TournamentEntrant.find({ TournamentId: { $in: events } }).lean(),
    Players.find({}, 'Name').lean(),
    Tournaments.find({ _id: { $in: events } }, 'Name SourceGame').lean(),
  ]);
  const { rows, problems } = planMovedResults({ entrants, players, decisions });
  const event = new Map(tournaments.map((t) => [String(t._id), `${t.Name} (${t.SourceGame})`]));
  const lines = new Map();
  rows.forEach((r) => {
    const line = `${r.playerName}: "${r.rawName}" -> ${r.targetName || 'no page'}`;
    lines.set(line, [...(lines.get(line) || []), event.get(String(r.tournamentId))]);
  });
  [...lines].forEach(([line, at]) => console.log(`${line} x${at.length}\n    ${at.join('\n    ')}`));
  const moved = rows.filter((r) => r.after.PlayerId).length;
  console.log(`\nMoved to the right page: ${moved}. Taken off: ${rows.length - moved}.`);
  if (problems.length) throw new Error(`nothing was changed:\n  ${problems.join('\n  ')}`);
  if (!process.argv.includes('--apply')) {
    console.log('Nothing was changed. Add --apply to save.');
    return;
  }
  const file = path.join(__dirname, '..', 'logs', `moved-results-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify(rows, null, 2));
  console.log(`Saved ${await save(rows, 'before', 'after')} of ${rows.length}. To undo: node scripts/move-results.js --undo ${file}`);
}

main()
  .catch((err) => { console.error(err.message); process.exitCode = 1; })
  .finally(() => db.disconnect());
