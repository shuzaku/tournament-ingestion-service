// Which game a wiki page is about, from its address.
//
// Per-game pages end in a short code ("Frosty Faustings/2027/GGST"), sometimes
// followed by a stage. An editor who copies one game's page to make another's
// can leave the old game in its infobox, which puts the page in the wrong
// game's category. The address is what other pages link to, so it wins.
const allGames = require('../config/games');

const CODES = {
  Tokon: 'marvel-tokon',
  AL: 'avatar-legends',
  IVS: 'invincible-vs',
  '2XKO': '2xko',
  CotW: 'fatal-fury-cotw',
  T8: 'tekken-8',
  UNI2: 'under-night-in-birth-2',
  GBVSR: 'granblue-fantasy-versus-rising',
  MK1: 'mortal-kombat-1',
  SF6: 'street-fighter-6',
  GGST: 'guilty-gear-strive',
  DBFZ: 'dbfz',
};

/** The game config named in a page title, or null when it names none or several. */
function gameFromTitle(pageTitle) {
  const keys = new Set(String(pageTitle || '').split('/').slice(1).map((part) => CODES[part.trim()]).filter(Boolean));
  if (keys.size !== 1) return null;
  const [key] = keys;
  return allGames.find((g) => g.key === key) || null;
}

module.exports = { gameFromTitle, CODES };
