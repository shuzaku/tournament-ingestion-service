// Shared CLI game-selection helper, used by both src/app.js and
// scripts/run-discovery.js so "run for just one game" works the same way in
// both the full pipeline and the discovery-only script.
const allGames = require('./games');

function resolveGameSelection(argv) {
  if (!argv || argv.length === 0) return allGames;

  const validKeys = new Set(allGames.map((g) => g.key));
  const unknown = argv.filter((k) => !validKeys.has(k));
  if (unknown.length > 0) {
    console.error(
      `Unknown game key(s): ${unknown.join(', ')}\n` +
      `Valid keys: ${allGames.map((g) => g.key).join(', ')}`
    );
    process.exit(1);
  }

  return allGames.filter((g) => argv.includes(g.key));
}

module.exports = { resolveGameSelection, allGames };
