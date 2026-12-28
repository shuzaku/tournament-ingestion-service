// Replaces a tournament's Liquipedia results with the full start.gg results,
// for tournaments that were filled from Liquipedia but do link to start.gg.
//
// Running syncBracket() on its own would NOT do this safely: start.gg rows are
// keyed by start.gg ids and Liquipedia rows by SourceKey, so neither upsert ever
// finds the other source's row. Every person and match in both would be stored
// twice. So: check it is the same event, import start.gg in full, then remove
// the Liquipedia rows. If the import fails, its rows are removed instead and the
// tournament is left as it was.
//
// Refuses rather than guesses, like derive-placements.js. A refused tournament
// keeps its Liquipedia results.
const { gql } = require('./client');
const { syncBracket } = require('./fetch-bracket');
const { isEventFinal } = require('./completion');
const Tournaments = require('../../models/tournaments');
const TournamentEntrant = require('../../models/tournament-entrants');
const TournamentSet = require('../../models/tournament-sets');
const TournamentStanding = require('../../models/tournament-standings');

const MIN_NAME_OVERLAP = 0.7; // share of Liquipedia names that must be among start.gg's top finishers
const MIN_SHARED_NAMES = 3;
const TOP_FINISHERS = 100;
const MAX_CANDIDATES = 3;

const EVENTS_QUERY = `
  query UpgradeEvents($slug: String, $videogameId: [ID]!) {
    tournament(slug: $slug) {
      id
      events(filter: { videogameId: $videogameId }) {
        id name slug state numEntrants
        teamRosterSize { maxPlayers }
        sets(page: 1, perPage: 1, filters: { state: [3] }) { pageInfo { total } }
      }
    }
  }
`;

const TOP_QUERY = `
  query UpgradeTop($eventId: ID!, $perPage: Int!) {
    event(id: $eventId) {
      standings(query: { page: 1, perPage: $perPage }) {
        nodes { placement entrant { id name } }
      }
    }
  }
`;

/** Liquipedia's `startgg=` value -> { slug, eventSlug }. Accepts a missing "tournament/". */
function parseRef(rawRef) {
  const parts = String(rawRef || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^(www\.)?(start|smash)\.gg\//i, '')
    .split(/[?#]/)[0]
    .replace(/^\/+/, '')
    .replace(/^tournament\//, '')
    .split('/');
  if (!parts[0]) return null;
  const isEvent = parts[1] === 'event' || parts[1] === 'events';
  return { slug: `tournament/${parts[0]}`, eventSlug: (isEvent && parts[2]) || null };
}

/** "SPONSOR | Tag" and "tag." compare equal. Keeps non-Latin letters. */
function nameKey(name) {
  return String(name || '')
    .normalize('NFKC')
    .split(/[|丨]/).pop() // Chinese tags use 丨 between team and name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/** Pure check: do these start.gg finishers and Liquipedia rows describe one event? */
function compareEvents({ liquipediaNames, liquipediaChampions, liquipediaSetCount, finishers, setCount }) {
  const sgNames = new Set(finishers.map((f) => nameKey(f.name)).filter(Boolean));
  const lpNames = [...new Set(liquipediaNames.map(nameKey).filter(Boolean))];
  const shared = lpNames.filter((n) => sgNames.has(n)).length;
  const comparable = Math.min(lpNames.length, sgNames.size);
  const overlap = comparable ? shared / comparable : 0;

  const lpChampions = liquipediaChampions.map(nameKey).filter(Boolean);
  const sgChampions = finishers.filter((f) => f.placement === 1).map((f) => nameKey(f.name));

  let reason = null;
  if (shared < Math.min(MIN_SHARED_NAMES, lpNames.length) || shared === 0) reason = `only ${shared} shared name(s)`;
  else if (overlap < MIN_NAME_OVERLAP) reason = `only ${Math.round(overlap * 100)}% of names match`;
  else if (lpChampions.length && !lpChampions.some((c) => sgChampions.includes(c))) reason = 'different winner';
  else if (setCount < liquipediaSetCount) reason = `start.gg has fewer matches (${setCount} < ${liquipediaSetCount})`;
  return { ok: !reason, reason, shared, overlap };
}

/** Matches between two people. Liquipedia also lists byes, which start.gg doesn't count. */
function countRealSets(sets, entrants) {
  const byes = new Set(entrants.filter((e) => nameKey(e.RawName) === 'bye').map((e) => String(e._id)));
  const isPerson = (id) => Boolean(id) && !byes.has(String(id));
  return sets.filter((s) => isPerson(s.Entrant1Id) && isPerson(s.Entrant2Id)).length;
}

async function loadLiquipediaRows(tournamentId) {
  const entrants = await TournamentEntrant.find({ TournamentId: tournamentId, Source: 'liquipedia' }).lean();
  const [sets, standings] = await Promise.all([
    TournamentSet.find({ TournamentId: tournamentId, Source: 'liquipedia' }).lean(),
    TournamentStanding.find({ TournamentId: tournamentId, EntrantId: { $in: entrants.map((e) => e._id) } }).lean(),
  ]);
  return { entrants, sets, standings };
}

/**
 * Finds the start.gg event to use. Reads only. `confirmedEventId` is an event a
 * person has checked is the right one: its names and match count aren't compared,
 * but it must still be on the linked tournament, finished and unused.
 */
async function planUpgrade(tournamentDoc, videogameId, { confirmedEventId = null } = {}) {
  const refuse = (reason) => ({ ok: false, reason });
  const ref = parseRef(tournamentDoc.LiquipediaStartggRef);
  if (!ref) return refuse('no usable start.gg link');
  if (!videogameId) return refuse('no start.gg id for this game');

  const rows = await loadLiquipediaRows(tournamentDoc._id);
  const data = await gql(EVENTS_QUERY, { slug: ref.slug, videogameId: [videogameId] });
  if (!data.tournament) return refuse('link does not open a start.gg tournament');

  const events = data.tournament.events || [];
  const exact = confirmedEventId
    ? events.find((e) => Number(e.id) === confirmedEventId)
    : ref.eventSlug && events.find((e) => e.slug.endsWith(`/event/${ref.eventSlug}`));
  if (confirmedEventId && !exact) return refuse(`event ${confirmedEventId} is not on the linked tournament`);
  const isSolo = (e) => ((e.teamRosterSize && e.teamRosterSize.maxPlayers) || 1) === 1;
  // Team entries hold several people, and syncBracket only stores the first.
  if (exact && !isSolo(exact)) return refuse('team event');
  const candidates = (exact ? [exact] : events.filter(isSolo))
    .filter((e) => e.sets.pageInfo.total > 0)
    .sort((a, b) => (b.numEntrants || 0) - (a.numEntrants || 0))
    .slice(0, MAX_CANDIDATES);
  if (candidates.length === 0) return refuse('no singles event for this game with finished matches');

  const nameById = new Map(rows.entrants.map((e) => [String(e._id), e.RawName]));
  const reasons = [];
  for (const event of candidates) {
    const owner = await Tournaments.findOne(
      { StartggEventId: Number(event.id), _id: { $ne: tournamentDoc._id } }, 'Name'
    ).lean();
    if (owner) { reasons.push(`"${event.name}": already used by "${owner.Name}"`); continue; }
    if (!isEventFinal({ state: event.state, endDate: tournamentDoc.EndDate || tournamentDoc.EventDate })) {
      reasons.push(`"${event.name}": not finished`); continue;
    }

    const top = await gql(TOP_QUERY, { eventId: event.id, perPage: TOP_FINISHERS });
    const finishers = ((top.event && top.event.standings && top.event.standings.nodes) || [])
      .filter((n) => n.entrant)
      .map((n) => ({ placement: n.placement, name: n.entrant.name }));
    const check = compareEvents({
      liquipediaNames: rows.entrants.map((e) => e.RawName),
      liquipediaChampions: rows.standings.filter((s) => s.Placement === 1).map((s) => nameById.get(String(s.EntrantId))),
      liquipediaSetCount: countRealSets(rows.sets, rows.entrants),
      finishers,
      setCount: event.sets.pageInfo.total,
    });
    if (check.ok || confirmedEventId) {
      return {
        ok: true,
        confirmed: Boolean(confirmedEventId),
        startggId: Number(data.tournament.id),
        eventId: Number(event.id),
        eventName: event.name,
        slug: event.slug,
        expectedSets: event.sets.pageInfo.total,
        overlap: check.overlap,
        rows,
      };
    }
    reasons.push(`"${event.name}": ${check.reason}`);
  }
  return refuse(reasons.join('; '));
}

/**
 * The start.gg row for a Liquipedia row: same name, or else the only one in the
 * same final place whose tag ends with that name ("GTW-XiaoCai" for "XiaoCai").
 */
function findSamePerson(old, fresh) {
  const key = nameKey(old.RawName);
  if (!key) return null;
  const same = fresh.filter((e) => nameKey(e.RawName) === key);
  if (same.length) return same.length === 1 ? same[0] : null; // two people with one tag: don't guess
  if (key.length < 4 || old.FinalPlacement == null) return null;
  const close = fresh.filter((e) => e.FinalPlacement === old.FinalPlacement && nameKey(e.RawName).endsWith(key));
  return close.length === 1 ? close[0] : null;
}

/**
 * The unlinked start.gg row whose start.gg account is linked to this player, and
 * to nobody else, in at least two other tournaments ("ひなお/Hinao" for "Hinao").
 */
async function findByAccount(playerId, fresh) {
  const free = fresh.filter((e) => !e.PlayerId && e.StartggPlayerId != null);
  if (free.length === 0) return null;
  const known = await TournamentEntrant.find(
    { StartggPlayerId: { $in: free.map((e) => e.StartggPlayerId) }, PlayerId: { $ne: null } }, 'StartggPlayerId PlayerId'
  ).lean();
  const hits = free.filter((e) => {
    const links = known.filter((k) => k.StartggPlayerId === e.StartggPlayerId);
    return links.length >= 2 && links.every((k) => String(k.PlayerId) === String(playerId));
  });
  return hits.length === 1 ? hits[0] : null;
}

async function removeStartggRows(tournamentId) {
  const ids = await TournamentEntrant.distinct('_id', { TournamentId: tournamentId, StartggEntrantId: { $ne: null } });
  await TournamentStanding.deleteMany({ TournamentId: tournamentId, EntrantId: { $in: ids } });
  await TournamentSet.deleteMany({ TournamentId: tournamentId, StartggSetId: { $ne: null } });
  await TournamentEntrant.deleteMany({ _id: { $in: ids } });
}

/** start.gg doesn't give prize money, and may spell a linked player's tag differently. */
async function carryOver(tournamentId, rows) {
  const fresh = await TournamentEntrant.find({ TournamentId: tournamentId, StartggEntrantId: { $ne: null } }).lean();
  const prizeByEntrant = new Map(rows.standings.filter((s) => s.PrizeAmount != null).map((s) => [String(s.EntrantId), s.PrizeAmount]));
  let players = 0;
  let prizes = 0;
  const unplaced = []; // known players with no matching start.gg entry
  for (const old of rows.entrants) {
    let now = findSamePerson(old, fresh);
    if (!now && old.PlayerId && !fresh.some((e) => String(e.PlayerId) === String(old.PlayerId))) {
      now = await findByAccount(old.PlayerId, fresh);
    }
    if (!now) {
      if (old.PlayerId && !fresh.some((e) => String(e.PlayerId) === String(old.PlayerId))) unplaced.push(old.RawName);
      continue;
    }
    if (old.PlayerId && !now.PlayerId) {
      await TournamentEntrant.updateOne(
        { _id: now._id },
        { $set: { PlayerId: old.PlayerId, MatchMethod: old.MatchMethod, MatchConfidence: old.MatchConfidence } }
      );
      await TournamentStanding.updateMany({ TournamentId: tournamentId, EntrantId: now._id }, { $set: { PlayerId: old.PlayerId } });
      players += 1;
    }
    if (prizeByEntrant.has(String(old._id))) {
      const r = await TournamentStanding.updateOne(
        { TournamentId: tournamentId, EntrantId: now._id },
        { $set: { PrizeAmount: prizeByEntrant.get(String(old._id)) } }
      );
      prizes += r.matchedCount;
    }
  }
  return { players, prizes, unplaced };
}

async function removeLiquipediaRows(tournamentId, rows) {
  await TournamentStanding.deleteMany({ TournamentId: tournamentId, EntrantId: { $in: rows.entrants.map((e) => e._id) } });
  await TournamentSet.deleteMany({ TournamentId: tournamentId, Source: 'liquipedia' });
  await TournamentEntrant.deleteMany({ TournamentId: tournamentId, Source: 'liquipedia' });
}

/** Writes. `plan` comes from planUpgrade(); `sync` is replaceable for tests. */
async function applyUpgrade(tournamentDoc, plan, { sync = syncBracket } = {}) {
  const fields = ['StartggId', 'StartggEventId', 'StartggSlug', 'SyncStatus', 'LastSyncedAt', 'EntrantCount'];
  const before = Object.fromEntries(fields.map((f) => [f, tournamentDoc[f]]));

  let result;
  let carried;
  try {
    tournamentDoc.StartggId = plan.startggId;
    tournamentDoc.StartggEventId = plan.eventId;
    tournamentDoc.StartggSlug = plan.slug;
    result = await sync(tournamentDoc);
    if (!result.final) throw new Error('start.gg event is not finished');
    if (!result.entrantCount || !result.standingCount || (!plan.confirmed && result.setCount < countRealSets(plan.rows.sets, plan.rows.entrants)) || result.setCount < plan.expectedSets) {
      throw new Error(`import looks incomplete (${JSON.stringify(result)})`);
    }
    carried = await carryOver(tournamentDoc._id, plan.rows);
  } catch (err) {
    await removeStartggRows(tournamentDoc._id);
    fields.forEach((f) => { tournamentDoc[f] = before[f]; });
    await tournamentDoc.save();
    throw err;
  }

  // From here the start.gg data is complete, so a failure is finished by
  // running this again (see finishUpgrade), never by going back.
  await removeLiquipediaRows(tournamentDoc._id, plan.rows);
  return { ...result, carried, replaced: { entrants: plan.rows.entrants.length, sets: plan.rows.sets.length, standings: plan.rows.standings.length } };
}

/** A run stopped after the import but before the clean-up leaves both sources. */
async function finishUpgrade(tournamentDoc) {
  const rows = await loadLiquipediaRows(tournamentDoc._id);
  await carryOver(tournamentDoc._id, rows);
  await removeLiquipediaRows(tournamentDoc._id, rows);
}

module.exports = { parseRef, nameKey, compareEvents, countRealSets, findSamePerson, findByAccount, planUpgrade, applyUpgrade, finishUpgrade, loadLiquipediaRows };
