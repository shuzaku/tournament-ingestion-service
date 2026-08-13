// Verifies extractSlug() in src/startgg/match-tournament.js.
//
// Every "tournament-only" case below is a real Liquipedia `startgg=` value from
// the live collection. They used to return null, which skipped the
// authoritative ref path and left fuzzy name matching to guess — 29 tournaments
// were mis-bound that way, mostly to an adjacent event in the same series.
const assert = require('assert');
const { extractSlug } = require('../src/startgg/match-tournament');

let failures = 0;
function eq(actual, expected, label) {
  const ok = actual === expected;
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`);
  if (!ok) console.log(`       expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// --- event forms still win (unchanged behaviour) -------------------------
eq(extractSlug('tournament/evo-2026/event/invincible-vs'),
   'tournament/evo-2026/event/invincible-vs', 'full event form');
eq(extractSlug('texas-showdown-2025/event/guilty-gear-strive'),
   'tournament/texas-showdown-2025/event/guilty-gear-strive', 'prefix-omitted event form');
eq(extractSlug('https://www.start.gg/tournament/evo-2026/event/sf6'),
   'tournament/evo-2026/event/sf6', 'full URL with event');
eq(extractSlug('tournament/x/event/y/brackets/123/456'),
   'tournament/x/event/y', 'event form with a trailing bracket path');

// --- tournament-only forms (the fix) -------------------------------------
eq(extractSlug('tournament/fwat-gbvsr-awt-2024-online-silver-ranking-event-asia/details'),
   'tournament/fwat-gbvsr-awt-2024-online-silver-ranking-event-asia', '/details suffix');
eq(extractSlug('tournament/mk1-interkontinental-kombat-europe-east-regional-finals/'),
   'tournament/mk1-interkontinental-kombat-europe-east-regional-finals', 'trailing slash');
eq(extractSlug('tournament/br-kumite-world-warrior-2023-brazil-3/details'),
   'tournament/br-kumite-world-warrior-2023-brazil-3', '/details, second real sample');
eq(extractSlug('tournament/sodium-showdown-xxiv'),
   'tournament/sodium-showdown-xxiv', 'bare tournament slug');
eq(extractSlug('https://start.gg/tournament/evo-2026/details'),
   'tournament/evo-2026', 'full URL, tournament only');
eq(extractSlug('tournament/evo-2026/overview?tab=x'),
   'tournament/evo-2026', 'query string and non-identifying segment');

// --- must still refuse ---------------------------------------------------
// The literal "tournament/" prefix is required for the tournament-only form:
// without it any stray string would be accepted as a slug.
eq(extractSlug('evo-2026'), null, 'bare name with no tournament/ prefix is refused');
eq(extractSlug('see the bracket on start.gg'), null, 'prose is refused');
eq(extractSlug(''), null, 'empty string');
eq(extractSlug(null), null, 'null');
eq(extractSlug(undefined), null, 'undefined');

console.log('');
if (failures) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All extractSlug checks passed.');
