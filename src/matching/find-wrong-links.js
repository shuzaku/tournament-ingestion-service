// Finds results that the old "closest name" guess put on someone else's page.
// Pure, no Mongo access, so it's directly testable.
//
// The import stopped guessing in December 2026, but links made before that were
// left in place. Failing today's name rules is not proof: "BigDame21" may well
// be "bigdame". So a link only counts as wrong when the page is known to be
// someone else's: its own name is used by a different start.gg account, or by
// another entrant in the same event.
const { choosePlayer, looseKey } = require('./choose-player');

const EXACT = ['exact-name', 'exact-slug', 'account', 'manual'];
const LONG_NAME = 8;
const NEARLY_SAME = 0.9;

// Signs that it is the same person after all, perhaps on a second account.
function doubt(entrant, player, seenInVideo) {
  const [raw, name] = [looseKey(entrant.RawName), looseKey(player.Name)];
  if (seenInVideo) return 'a video of the event shows that player';
  if (raw === name) return 'only spacing or punctuation differs';
  const words = String(entrant.RawName).split(/[\s|/丨]+/).map(looseKey);
  if (words.length > 1 && words.includes(name)) return 'the name with a team or tag added';
  if (Math.min(raw.length, name.length) >= LONG_NAME && entrant.MatchConfidence >= NEARLY_SAME) return 'an unusual name that is nearly the same';
  return null;
}

/**
 * @param {object} index from buildIndex()
 * @param {{ _id, Name }[]} players
 * @param {{ _id, TournamentId, RawName, PlayerId, StartggPlayerId, MatchMethod, MatchConfidence, Source }[]} entrants every linked entrant
 * @param {{ TournamentId, Team1Players, Team2Players }[]} videos
 * @returns {{ wrong: object[], held: object[] }} each { entrant, player, reason }, held ones with a doubt too
 */
function findWrongLinks(index, players, entrants, videos) {
  const byId = new Map(players.map((p) => [String(p._id), p]));
  const accounts = new Map(); // player -> accounts linked by the page's real name
  const seats = new Map(); // "tournament/player" -> sources of entrants with the real name
  for (const e of entrants) {
    if (!EXACT.includes(e.MatchMethod)) continue;
    const id = String(e.PlayerId);
    if (e.StartggPlayerId != null) accounts.set(id, (accounts.get(id) || new Set()).add(e.StartggPlayerId));
    const seat = `${e.TournamentId}/${id}`;
    seats.set(seat, (seats.get(seat) || new Set()).add(e.Source || 'startgg'));
  }
  const inVideos = new Set();
  for (const v of videos) {
    [...(v.Team1Players || []), ...(v.Team2Players || [])].forEach((p) => inVideos.add(`${v.TournamentId}/${p.Id}`));
  }

  const wrong = [];
  const held = [];
  for (const entrant of entrants) {
    const player = byId.get(String(entrant.PlayerId));
    if (!player || entrant.MatchMethod !== 'fuzzy' || choosePlayer(index, entrant.RawName, entrant.StartggPlayerId)) continue;

    const seat = `${entrant.TournamentId}/${entrant.PlayerId}`;
    const pageAccounts = accounts.get(String(entrant.PlayerId)) || new Set();
    // The same event read from two sources can list one person twice.
    const realOneIsThere = (seats.get(seat) || new Set()).has(entrant.Source || 'startgg');
    let reason = null;
    if (pageAccounts.has(entrant.StartggPlayerId)) continue;
    if (realOneIsThere) reason = 'the real one is in the same event';
    else if (entrant.StartggPlayerId != null && pageAccounts.size) reason = 'the page belongs to a different start.gg account';
    if (!reason) continue;

    const why = doubt(entrant, player, inVideos.has(seat) && !realOneIsThere);
    if (why) held.push({ entrant, player, reason, doubt: why });
    else wrong.push({ entrant, player, reason });
  }
  return { wrong, held };
}

module.exports = { findWrongLinks };
