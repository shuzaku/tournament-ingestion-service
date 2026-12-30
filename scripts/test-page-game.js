// Checks src/liquipedia/page-game.js and which tournaments are looked for on
// start.gg again. No database or network.
const { gameFromTitle, CODES } = require('../src/liquipedia/page-game');
const { toMatchFilter } = require('../src/startgg/match-tournament');
const allGames = require('../src/config/games');

let failures = 0;
function check(got, want, message) {
  const ok = got === want;
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${message}${ok ? '' : ` (got ${got}, wanted ${want})`}`);
}
const game = (title) => { const g = gameFromTitle(title); return g ? g.key : null; };

check(game('Evolution Championship Series/2027/Singapore/GGST'), 'guilty-gear-strive', 'the page that said Tokon by mistake is Guilty Gear');
check(game('Evolution Championship Series/2027/Singapore/Tokon'), 'marvel-tokon', 'the real Tokon page stays Tokon');
check(game('ARC World Tour/2026-27/Finals/GGST/Last Chance Qualifier'), 'guilty-gear-strive', 'a stage after the game is fine');
check(game('Capcom Cup/13'), null, 'a page that names no game is left to its category');
check(game('Series/GGST/2027/SF6'), null, 'a page that names two games is left to its category');
check(game('T8'), null, 'a series name is not a game code');
check(new Set(Object.values(CODES)).size === allGames.length && allGames.every((g) => Object.values(CODES).includes(g.key)), true, 'every game has a code');

const searchable = new Set(['2xko', 'fatal-fury-cotw', 'granblue-fantasy-versus-rising', 'mortal-kombat-1', 'street-fighter-6']);
check(allGames.filter((g) => !g.startggVideogameId && !searchable.has(g.key)).length, 0, "games start.gg's search can't settle have their id set");

const now = new Date('2027-01-04T08:00:00Z');
const [first, retry] = toMatchFilter(now).$or;
const retried = (day) => new Date(`${day}T00:00:00Z`) >= retry.EventDate.$gte;
check(first.SyncStatus, 'discovered', 'new tournaments are looked for whatever their date');
check(retry.SyncStatus, 'unmatched', 'ones not found before are looked for again');
check(retried('2027-01-28'), true, 'an upcoming one is tried again');
check(retried('2026-12-20'), true, 'so is a recent one');
check(retried('2026-11-20'), false, 'an old one is not');

if (failures) { console.error(`${failures} check(s) failed.`); process.exit(1); }
console.log('All page-game checks passed.');
