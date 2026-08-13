// Shared helper for mapping a game's Liquipedia-derived `displayName`
// (src/config/games.js) to its Fighters-Edge Games._id.
//
// Why this exists: the naive `Games.findOne({ Title: displayName })` lookup
// that used to live inline in discover.js silently returned null for any
// game whose Games.Title in Mongo doesn't byte-for-byte match Liquipedia's
// title formatting (colons, dashes, diacritics like the macron in "Tōkon",
// etc). That's exactly what happened for 6 of the 12 games — see
// scripts/backfill-game-id.js's investigation. This resolver tries
// progressively looser matches and reports *how* it matched so callers can
// log/flag anything below "exact".
//
// Games are cached in-memory per process since there are only a few dozen
// and this gets called once per tournament page otherwise.
const Games = require('../../models/games');

function normalizeTitle(s) {
  return String(s || '')
    .normalize('NFKD')
    .replace(new RegExp('[\\u0300-\\u036f]', 'g'), '') // strip diacritics (combining marks left after NFKD), e.g. o-macron -> o
    .toLowerCase()
    .replace(/[:\-–—_.]/g, ' ') // colons/dashes/underscores/dots -> space
    .replace(/[^\w\s]/g, ' ') // strip remaining punctuation (brackets, etc.)
    .replace(/\s+/g, ' ')
    .trim();
}

// Removes spaces entirely on top of normalizeTitle, so word-boundary
// differences ("Under Night" vs "Undernight", "Dragon Ball" vs "Dragonball")
// don't defeat the substring-containment tier below.
function compactTitle(s) {
  return normalizeTitle(s).replace(/\s+/g, '');
}

let gamesCache = null;

async function loadGamesCache() {
  if (gamesCache) return gamesCache;
  const docs = await Games.find({}, 'Title').lean();
  gamesCache = docs.map((d) => ({
    id: d._id,
    title: d.Title,
    normalized: normalizeTitle(d.Title),
    compact: compactTitle(d.Title),
  }));
  return gamesCache;
}

// Call after writing to the Games collection mid-process (not needed in
// normal operation — the ingestion pipeline never creates Games docs).
function resetGamesCache() {
  gamesCache = null;
}

// Returns { id, title, method } where method is 'exact' | 'normalized' |
// 'contains' | 'compact', or null if nothing could be confidently resolved.
async function resolveGameDoc(displayName) {
  if (!displayName) return null;
  const games = await loadGamesCache();

  const exact = games.find((g) => g.title === displayName);
  if (exact) return { id: exact.id, title: exact.title, method: 'exact' };

  const norm = normalizeTitle(displayName);
  const normMatch = games.find((g) => g.normalized === norm);
  if (normMatch) return { id: normMatch.id, title: normMatch.title, method: 'normalized' };

  // Next tier: unambiguous substring match either direction (e.g. Games.Title
  // "Under Night In-Birth II [Sys:Celes]" contains our normalized "under night in birth ii").
  const contains = games.filter(
    (g) => g.normalized.includes(norm) || norm.includes(g.normalized)
  );
  if (contains.length === 1) {
    return { id: contains[0].id, title: contains[0].title, method: 'contains' };
  }

  // Loosest tier: same as above but with spaces removed too, so word-boundary
  // spelling differences ("Under Night" vs "Undernight", "Dragon Ball" vs
  // "Dragonball") don't defeat the match.
  const compact = compactTitle(displayName);
  const compactContains = games.filter(
    (g) => g.compact.includes(compact) || compact.includes(g.compact)
  );
  if (compactContains.length === 1) {
    return { id: compactContains[0].id, title: compactContains[0].title, method: 'compact' };
  }

  return null;
}

module.exports = { resolveGameDoc, normalizeTitle, resetGamesCache };
