// Finds unlinked entrants who are now known players, using the event's own
// match videos as proof. Pure, no Mongo access, so it's directly testable.
//
// Entrants are linked once, when their bracket is imported. Anyone whose player
// page is made later (the video import makes them) would stay unlinked forever.
//
// A name alone is not enough: plenty of strangers share one. So both people in
// a set must be the two people in one of the event's videos.
const { choosePlayer } = require('./choose-player');

const key = (id) => (id == null ? null : String(id));
const pairKey = (a, b) => [a, b].sort().join('|');

/**
 * @param {object} index from buildIndex()
 * @param {{ _id, TournamentId, RawName, StartggPlayerId, PlayerId }[]} entrants
 * @param {{ TournamentId, Entrant1Id, Entrant2Id }[]} sets
 * @param {{ TournamentId, Team1Players, Team2Players }[]} videos
 * @param {{ playerId, startggPlayerId }[]} playerAccounts accounts already linked to each player
 * @returns {{ links: object[], held: object[] }} each { entrant, playerId, confidence, method }, held ones with a reason
 */
function findRelinks(index, entrants, sets, videos, playerAccounts) {
  const videoPairs = new Set(); // "tournament/player|player"
  for (const v of videos) {
    const [one, two] = [v.Team1Players || [], v.Team2Players || []];
    if (one.length !== 1 || two.length !== 1 || !one[0].Id || !two[0].Id) continue; // team matches
    videoPairs.add(`${v.TournamentId}/${pairKey(key(one[0].Id), key(two[0].Id))}`);
  }

  // Who each entrant is, or would be if looked up today.
  const people = new Map();
  for (const entrant of entrants) {
    const found = entrant.PlayerId
      ? { playerId: entrant.PlayerId }
      : choosePlayer(index, entrant.RawName, entrant.StartggPlayerId);
    if (found) people.set(key(entrant._id), { entrant, ...found });
  }

  const proven = new Map();
  for (const set of sets) {
    const pair = [people.get(key(set.Entrant1Id)), people.get(key(set.Entrant2Id))];
    if (!pair[0] || !pair[1]) continue;
    if (!videoPairs.has(`${set.TournamentId}/${pairKey(key(pair[0].playerId), key(pair[1].playerId))}`)) continue;
    pair.filter((p) => !p.entrant.PlayerId).forEach((p) => proven.set(key(p.entrant._id), p));
  }

  const accounts = new Map(); // player -> every account linked, or about to be
  const addAccount = (playerId, account) => {
    if (account == null) return;
    const id = key(playerId);
    accounts.set(id, (accounts.get(id) || new Set()).add(account));
  };
  playerAccounts.forEach((a) => addAccount(a.playerId, a.startggPlayerId));
  const alreadyTheirs = new Set(playerAccounts.map((a) => `${a.playerId}/${a.startggPlayerId}`));
  proven.forEach((p) => addAccount(p.playerId, p.entrant.StartggPlayerId));

  // One person can't be two entrants in the same event.
  const seats = new Map();
  const seat = (p) => `${p.entrant.TournamentId}/${p.playerId}`;
  people.forEach((p) => {
    if (p.entrant.PlayerId || proven.has(key(p.entrant._id))) seats.set(seat(p), (seats.get(seat(p)) || 0) + 1);
  });

  const links = [];
  const held = [];
  for (const p of proven.values()) {
    const others = [...(accounts.get(key(p.playerId)) || [])].filter((a) => a !== p.entrant.StartggPlayerId);
    if (seats.get(seat(p)) > 1) held.push({ ...p, reason: 'another entrant in the event is that player' });
    // An account the page already has from other events can't be a newcomer's.
    else if (p.method !== 'account' && others.length && !alreadyTheirs.has(`${p.playerId}/${p.entrant.StartggPlayerId}`)) held.push({ ...p, reason: 'the player has a different start.gg account' });
    else links.push(p);
  }
  return { links, held };
}

module.exports = { findRelinks };
