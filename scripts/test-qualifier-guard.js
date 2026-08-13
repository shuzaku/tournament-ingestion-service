// Verifies the qualifier guard in src/startgg/match-tournament.js — the fix for
// Esports World Cup 2024/2025/2026, where each main SF6 Liquipedia page got
// fuzzy-matched to its own Last Chance Qualifier's start.gg tournament and then
// served qualifier brackets as the main event.
const assert = require('assert');
const { isQualifierName } = require('../src/startgg/match-tournament');

let failures = 0;
function check(condition, message) {
  if (!condition) failures += 1;
  console.log(`${condition ? 'PASS' : 'FAIL'} ${message}`);
}

// --- recognised as qualifiers -------------------------------------------
[
  'Esports World Cup 2026: Street Fighter 6 - LCQ',
  'Esports World Cup/2026/SF6/Last Chance Qualifier',
  'esports-world-cup-2026-street-fighter-6-lcq',
  'Last_Chance_Qualifier',
  'Some Event Last-Chance Qualifier',
  'Kombat Klub Pro League MK1 LCQ e Grande',
].forEach((s) => check(isQualifierName(s) === true, `qualifier: "${s}"`));

// --- NOT qualifiers ------------------------------------------------------
[
  'Esports World Cup 2026',
  'Esports World Cup/2026/SF6',
  'Combo Breaker 2026',
  'EVO 2026',
  '',
  null,
  undefined,
].forEach((s) => check(isQualifierName(s) === false, `not a qualifier: "${s}"`));

// A bare "qualifier" must NOT count. These are real slugs from the live
// collection whose matches are correct — treating "qualifier" as a marker
// unmatched 78 of them. An event that awards qualifying slots is not a
// last-chance bracket.
[
  'tournament/brussels-challenge-major-edition-2026/event/fatal-fury-city-of-the-wolves-swc-2026-master-2-and-ewc-qualifier-2-slots',
  'tournament/clash-of-the-olympians-2025/event/coto2025-granblue-fantasy-versus-rising-gold-qualifier',
  'tournament/fatal-fury-cotw-swc-2025-qualifier-online-round-europe-1',
  'tournament/hero-esports-asian-champions-league-2/event/street-fighter-6-ewc-qualifier',
  'CPT 2026 World Warrior Qualifier',
].forEach((s) => check(isQualifierName(s) === false, `bare "qualifier" is NOT a marker: "${String(s).slice(0, 60)}…"`));

// `lcq` must be a standalone token, not a substring of an ordinary word.
check(isQualifierName('Alcqatraz Invitational') === false, 'does not match "lcq" inside a word');

// --- the polarity rule the matcher applies -------------------------------
const EWC_PAGE = 'Esports World Cup/2026/SF6';
const EWC_LCQ_PAGE = 'Esports World Cup/2026/SF6/Last Chance Qualifier';
const LCQ_CANDIDATE = 'Esports World Cup 2026: Street Fighter 6 - LCQ';

check(
  isQualifierName(EWC_PAGE) !== isQualifierName(LCQ_CANDIDATE),
  'main-event page vs LCQ candidate -> polarity differs, so the candidate is REJECTED (the actual bug)'
);
check(
  isQualifierName(EWC_LCQ_PAGE) === isQualifierName(LCQ_CANDIDATE),
  'LCQ page vs LCQ candidate -> polarity agrees, so the candidate stays ELIGIBLE'
);

console.log('');
if (failures) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All qualifier-guard checks passed.');
