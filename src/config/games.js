// The 12 target games, with their canonical Liquipedia page titles.
//
// `liquipediaTitle` is the exact page title used for API calls (categorymembers,
// prop=revisions) — MediaWiki title lookups are exact-match (modulo underscore/
// space normalization), so this has to match the live page precisely.
//
// Verified live against liquipedia.net/fighters (Aug 2026) for: MARVEL Tōkon:
// Fighting Souls, Avatar Legends, Invincible VS, Granblue Fantasy Versus:
// Rising, Guilty Gear -STRIVE-, Under Night In-Birth II. The other 6 are
// well-established titles at high confidence but were not individually
// re-checked live — `discover.js` logs any game whose category comes back
// empty so a bad title surfaces on the first run instead of silently
// producing zero tournaments.
//
// Rivals of Aether II and Super Smash Bros. Ultimate were removed from the
// original 14-game list at user request.
//
// `startggVideogameId` is intentionally left null here — Phase 0 setup
// resolves and caches these once via src/startgg/resolve-videogame-ids.js
// rather than hardcoding guessed IDs.
module.exports = [
  {
    key: 'marvel-tokon',
    liquipediaTitle: 'MARVEL Tōkon: Fighting Souls',
    displayName: 'MARVEL Tōkon: Fighting Souls',
    startggVideogameId: null,
    notes: 'Released Aug 6 2026 — very new, mostly showmatch-tier tournaments so far.',
  },
  {
    key: 'avatar-legends',
    liquipediaTitle: 'Avatar Legends',
    displayName: 'Avatar Legends',
    startggVideogameId: null,
    notes: 'Early access; confirm start.gg videogame entry exists before relying on Phase 2.',
  },
  {
    key: 'invincible-vs',
    liquipediaTitle: 'Invincible VS',
    displayName: 'Invincible VS',
    startggVideogameId: null,
    notes: 'No standard Liquipedia game hub page as of Aug 2026 — discovery must use the ' +
      'Category:Invincible VS Competitions fallback (see discover.js), not a hub-page walk. ' +
      'Re-check whether a hub page exists closer to build/run time.',
  },
  {
    key: '2xko',
    liquipediaTitle: '2XKO',
    displayName: '2XKO',
    startggVideogameId: null,
  },
  {
    key: 'fatal-fury-cotw',
    liquipediaTitle: 'Fatal Fury: City of the Wolves',
    displayName: 'Fatal Fury: City of the Wolves',
    startggVideogameId: null,
  },
  {
    key: 'tekken-8',
    liquipediaTitle: 'Tekken 8',
    displayName: 'Tekken 8',
    startggVideogameId: null,
    notes: 'User asked for "Turkic 8" — mapped to Tekken 8.',
  },
  {
    key: 'under-night-in-birth-2',
    liquipediaTitle: 'Under Night In-Birth II',
    displayName: 'Under Night In-Birth II',
    startggVideogameId: null,
    notes: 'User asked for "Undernock Inbirth 2". Confirmed live: liquipedia.net/fighters/Under_Night_In-Birth_II. ' +
      'The page\'s intro text calls it "Under Night In-Birth II [Sys:Celes]" as a subtitle, but the actual ' +
      'page/display title is just "Under Night In-Birth II".',
  },
  {
    key: 'granblue-fantasy-versus-rising',
    liquipediaTitle: 'Granblue Fantasy Versus: Rising',
    displayName: 'Granblue Fantasy Versus: Rising',
    startggVideogameId: null,
  },
  {
    key: 'mortal-kombat-1',
    liquipediaTitle: 'Mortal Kombat 1',
    displayName: 'Mortal Kombat 1',
    startggVideogameId: null,
    notes: 'User asked for "Mortombat 1" — mapped to Mortal Kombat 1.',
  },
  {
    key: 'street-fighter-6',
    liquipediaTitle: 'Street Fighter 6',
    displayName: 'Street Fighter 6',
    startggVideogameId: null,
  },
  {
    key: 'guilty-gear-strive',
    liquipediaTitle: 'Guilty Gear -STRIVE-',
    displayName: 'Guilty Gear -STRIVE-',
    startggVideogameId: 33945,
    notes: 'Confirmed live: liquipedia.net/fighters/Guilty_Gear_-STRIVE- (uppercase STRIVE). ' +
      'startggVideogameId hardcoded — auto-resolution failed because start.gg names this game ' +
      '"Guilty Gear: Strive" (colon) not "Guilty Gear -STRIVE-" (dashes), so the exact-displayName ' +
      'match in resolve-videogame-ids.js never fired. 33945 picked manually from the 10 live candidates ' +
      '(the only one that isn\'t an older Xrd/X2/Accent Core title or an unrelated DLC entry).',
  },
  {
    key: 'dbfz',
    liquipediaTitle: 'Dragon Ball FighterZ',
    displayName: 'Dragon Ball FighterZ',
    startggVideogameId: null,
  },
];
