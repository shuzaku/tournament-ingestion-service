// Finds strangers who ended up on one player page because they use the same
// name. Pure, no Mongo access, so it's directly testable.
//
// Names are all the import has to go on for a new start.gg account, so every
// "Zero" lands on the one Zero page. This works out whose page it is, then
// which of the other accounts are someone else. When either is unclear the page
// is left as it is: one person can have two accounts.
const { looseKey } = require('./choose-player');

const NAMED = ['exact-name', 'exact-slug'];
// A name this many accounts use is a common one, so a second account with it
// is most likely a stranger.
const COMMON_NAME = 4;
// Without a video, the owner has to have most of the page.
const OWNER_MIN_EVENTS = 5;
const OWNER_LEAD = 3;

const pairKey = (a, b) => [String(a), String(b)].sort().join('|');

// Entrants an event's video shows: they and their opponent in a set are the two
// players in the video.
function entrantsOnVideo(entrants, sets, videos) {
  const pairs = new Set();
  for (const v of videos) {
    const [one, two] = [v.Team1Players || [], v.Team2Players || []];
    if (one.length === 1 && two.length === 1) pairs.add(`${v.TournamentId}/${pairKey(one[0].Id, two[0].Id)}`);
  }
  const playerOf = new Map(entrants.filter((e) => e.PlayerId).map((e) => [String(e._id), e.PlayerId]));
  const shown = new Set();
  for (const s of sets) {
    const [a, b] = [playerOf.get(String(s.Entrant1Id)), playerOf.get(String(s.Entrant2Id))];
    if (!a || !b || !pairs.has(`${s.TournamentId}/${pairKey(a, b)}`)) continue;
    shown.add(String(s.Entrant1Id)).add(String(s.Entrant2Id));
  }
  return shown;
}

function findOwner(accounts) {
  const byHand = accounts.filter((a) => a.manual);
  if (byHand.length) return byHand.length === 1 ? { owner: byHand[0], how: 'linked by hand' } : null;
  const [first, second] = [...accounts].sort((a, b) => b.videos - a.videos);
  const [most, next] = [...accounts].sort((a, b) => b.events.size - a.events.size);
  // Videos are matched to pages by name too, so one alone can't outweigh an
  // account with more results, and two people on video means no clear owner.
  if (first.videos && !second.videos && first.events.size >= most.events.size) return { owner: first, how: 'shown in the page\'s videos' };
  if (first.videos) return null;
  if (most.events.size >= OWNER_MIN_EVENTS && most.events.size >= OWNER_LEAD * next.events.size) return { owner: most, how: 'has most of the results' };
  return null;
}

// The same game, and one stops before the other starts: maybe a new account.
function tookOver(a, b) {
  return [...a.games].some((g) => b.games.has(g)) && (a.last < b.first || b.last < a.first);
}

/**
 * @param {object} index from buildIndex()
 * @param {{ _id, Name }[]} players
 * @param {object[]} entrants every entrant with a start.gg account, linked or not
 * @param {{ _id, SourceGame, EventDate }[]} tournaments
 * @param {{ TournamentId, Entrant1Id, Entrant2Id }[]} sets of events with videos
 * @param {{ TournamentId, Team1Players, Team2Players }[]} videos
 * @returns {{ strangers: object[], elsewhere: object[], unsure: object[], noOwner: object[] }}
 *   elsewhere: accounts that already belong to another page, with its id as `target`
 */
function findSharedPages(index, players, entrants, tournaments, sets, videos) {
  const events = new Map(tournaments.map((t) => [String(t._id), t]));
  const shown = entrantsOnVideo(entrants, sets, videos);
  const users = new Map(); // name -> accounts that have used it
  const pages = new Map(); // player -> account -> what it has there
  for (const e of entrants) {
    const name = looseKey(e.RawName);
    users.set(name, (users.get(name) || new Set()).add(e.StartggPlayerId));
    if (!e.PlayerId) continue;
    const page = pages.get(String(e.PlayerId)) || new Map();
    pages.set(String(e.PlayerId), page);
    const account = page.get(e.StartggPlayerId) || { id: e.StartggPlayerId, events: new Set(), entrants: [], games: new Set(), first: Infinity, last: -Infinity, videos: 0, named: false, manual: false };
    page.set(e.StartggPlayerId, account);
    account.events.add(String(e.TournamentId));
    account.entrants.push(e);
    const event = events.get(String(e.TournamentId)) || {};
    if (event.SourceGame) account.games.add(event.SourceGame);
    if (event.EventDate) {
      account.first = Math.min(account.first, event.EventDate);
      account.last = Math.max(account.last, event.EventDate);
    }
    if (shown.has(String(e._id))) account.videos += 1;
    if (NAMED.includes(e.MatchMethod)) account.named = true;
    if (e.MatchMethod === 'manual') account.manual = true;
  }

  const strangers = [];
  const elsewhere = [];
  const unsure = [];
  const noOwner = [];
  for (const player of players) {
    // Pages reached only by a lookalike name are unlink-wrong-players.js's job.
    const all = [...(pages.get(String(player._id)) || new Map()).values()].filter((a) => a.named || a.manual);
    if (all.length < 2) continue;
    const accounts = all.filter((account) => {
      const known = index.byAccount.get(account.id);
      if (account.manual || account.videos || !known || known.tied || String(known.playerId) === String(player._id) || (!known.manual && (known.count < 2 || known.count <= account.entrants.length))) return true;
      elsewhere.push({ player, account, target: known.playerId, reason: 'belongs to another page' });
      return false;
    });
    if (accounts.length < 2) continue;
    const found = findOwner(accounts);
    if (!found) {
      noOwner.push({ player, accounts });
      continue;
    }
    const common = (users.get(looseKey(player.Name)) || new Set()).size;
    for (const account of accounts) {
      if (account === found.owner) continue;
      const row = { player, owner: found.owner, how: found.how, account, nameUsers: common };
      const met = [...account.events].some((id) => found.owner.events.has(id));
      if (account.manual) unsure.push({ ...row, reason: 'linked by hand' });
      else if (account.videos) unsure.push({ ...row, reason: 'shown in the page\'s videos' });
      else if (met) strangers.push({ ...row, reason: 'both entered the same event' });
      else if (tookOver(account, found.owner)) unsure.push({ ...row, reason: 'one account stops before the other starts' });
      else if (common >= COMMON_NAME) strangers.push({ ...row, reason: 'a common name' });
      else unsure.push({ ...row, reason: 'could be a second account' });
    }
  }
  return { strangers, elsewhere, unsure, noOwner };
}

module.exports = { findSharedPages };
