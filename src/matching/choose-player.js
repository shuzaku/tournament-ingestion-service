// Decides which Players document an entrant is, from their gamer tag and
// start.gg account. Pure, no Mongo access, so it's directly testable.
//
// Similar names are never guessed at: "Chato" is not "Hato" and "Toast" is not
// "asto". Guessing put thousands of results on strangers' profiles.

// Shorter tags that differ only in spacing ("A.K" and "AK") are often two people.
const MIN_LOOSE_LENGTH = 5;

function normalize(name) {
  return (name || '').trim().toLowerCase();
}

/** Letters and digits only, so "Ending Walker" and "endingwalker" compare equal. */
function looseKey(name) {
  return String(name || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function addFirst(map, key, value) {
  if (key && !map.has(key)) map.set(key, value);
}

/**
 * @param {{ _id: any, Name: string, Slug?: string }[]} players
 * @param {{ startggPlayerId: number, playerId: any, matchMethod: string, count: number }[]} accountLinks
 *   how often each account was linked to each player by exact name or by hand
 * @param {{ startggPlayerId: number, playerId: any }[]} separated
 *   accounts known to be someone else with the same name as that player
 */
function buildIndex(players, accountLinks, separated = []) {
  const ids = new Set(players.map((p) => String(p._id)));
  const byName = new Map();
  const bySlug = new Map();
  const byLoose = new Map();
  for (const p of players) {
    addFirst(byName, normalize(p.Name), p._id);
    addFirst(bySlug, normalize(p.Slug), p._id);
    const key = looseKey(p.Name);
    if (key.length >= MIN_LOOSE_LENGTH) byLoose.set(key, [...(byLoose.get(key) || []), p._id]);
  }

  const totals = new Map(); // account -> Map(playerId -> { playerId, manual, count })
  for (const { startggPlayerId, playerId, matchMethod, count } of accountLinks) {
    if (startggPlayerId == null || !ids.has(String(playerId))) continue;
    if (!totals.has(startggPlayerId)) totals.set(startggPlayerId, new Map());
    const forAccount = totals.get(startggPlayerId);
    const entry = forAccount.get(String(playerId)) || { playerId, manual: false, count: 0 };
    entry.manual = entry.manual || matchMethod === 'manual';
    entry.count += count;
    forAccount.set(String(playerId), entry);
  }
  const byAccount = new Map();
  for (const [account, forAccount] of totals) {
    const [best, next] = Array.from(forAccount.values()).sort((a, b) => b.manual - a.manual || b.count - a.count);
    const tied = Boolean(next) && next.manual === best.manual && next.count === best.count;
    byAccount.set(account, { ...best, tied });
  }

  const notPlayer = new Set(separated.map((s) => `${s.startggPlayerId}/${s.playerId}`));

  return { byName, bySlug, byLoose, byAccount, notPlayer };
}

/** @returns {{ playerId: any, confidence: number, method: string } | null} */
function choosePlayer(index, rawName, startggPlayerId) {
  const target = normalize(rawName);
  const allowed = (id) => (id && !index.notPlayer.has(`${startggPlayerId}/${id}`) ? id : null);
  const nameId = allowed(index.byName.get(target));
  const slugId = allowed(index.bySlug.get(target));
  const exact = nameId
    ? { playerId: nameId, confidence: 1, method: 'exact-name' }
    : slugId ? { playerId: slugId, confidence: 1, method: 'exact-slug' } : null;

  // The account is the person, whatever tag they enter with this time. A single
  // earlier link is outvoted by a tag that is exactly someone's name.
  const known = startggPlayerId != null ? index.byAccount.get(startggPlayerId) : null;
  if (known && (known.manual || (allowed(known.playerId) && (known.count >= 2 || !exact)))) {
    if (exact && String(exact.playerId) === String(known.playerId)) return exact;
    return { playerId: known.playerId, confidence: 1, method: 'account' };
  }
  if (exact) return exact;

  const loose = index.byLoose.get(looseKey(rawName)) || [];
  return loose.length === 1 && allowed(loose[0]) ? { playerId: loose[0], confidence: 0.95, method: 'fuzzy' } : null;
}

module.exports = { buildIndex, choosePlayer, looseKey };
