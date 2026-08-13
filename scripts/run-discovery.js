// Phase-1-only entry point: `npm run discover`.
//
// Runs just the Liquipedia discovery step and prints every tournament found,
// without touching start.gg at all. This is the fastest way to get "list of
// all those tournaments" (the first half of the original ask) and to sanity
// check the src/config/games.js title/category mappings before spending any
// start.gg rate-limit budget on matching.
//
// Supports an optional list of game keys as CLI args to run a subset instead
// of all 12 — handy for re-checking one or two games (e.g. after fixing a
// liquipediaTitle) without waiting on a full run:
//
//   node scripts/run-discovery.js                                # all 12 games
//   node scripts/run-discovery.js guilty-gear-strive              # just one
//   node scripts/run-discovery.js guilty-gear-strive under-night-in-birth-2
//
// `npm run discover` (no args) still runs all 12; see package.json for the
// `discover:games` shortcut that forwards args the same way.
require('dotenv').config();

const db = require('../src/db/connection');
const { discoverAll } = require('../src/liquipedia/discover');
const { resolveGameSelection } = require('../src/config/select-games');

async function main() {
  const games = resolveGameSelection(process.argv.slice(2));
  console.log(`[run-discovery] running for: ${games.map((g) => g.displayName).join(', ')}`);

  await db.connect();

  const found = [];
  const results = await discoverAll(games, {
    onTournament: (t) => found.push(t),
  });

  console.log('\n=== Discovered tournaments ===');
  found
    .sort((a, b) => (a.SourceGame || '').localeCompare(b.SourceGame || '') || (a.Name || '').localeCompare(b.Name || ''))
    .forEach((t) => {
      const date = t.EventDate ? t.EventDate.toISOString().slice(0, 10) : 'TBD';
      console.log(`[${t.SourceGame}] ${date} — ${t.Name} (${t.LiquipediaUrl})`);
    });

  console.log(`\nTotal: ${found.length} tournaments across ${games.length} game(s)`);

  const zeroResultGames = results.filter((r) => r.found === 0);
  if (zeroResultGames.length > 0) {
    console.warn(
      `\nWARNING: ${zeroResultGames.length} game(s) returned 0 tournaments — double-check ` +
      `liquipediaTitle in src/config/games.js for: ${zeroResultGames.map((r) => r.game).join(', ')}`
    );
  }

  await db.disconnect();
}

main().catch((err) => {
  console.error('[run-discovery] failed:', err);
  process.exitCode = 1;
});
