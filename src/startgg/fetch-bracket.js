// Phase 3 — pulls entrants, sets, and standings for a matched tournament's
// start.gg event, and upserts them into tournament-entrants / tournament-sets
// / tournament-standings.
//
// Entrants + standings query shapes verified against developer.start.gg docs
// (event-entrants, event-standings examples). The sets query's pagination
// envelope (`sets(page, perPage, sortType: STANDARD) { pageInfo { total }
// nodes { id slots { id entrant { id name } } } }`) is also verified from the
// docs; the additional per-set fields below (`fullRoundText`, `winnerId`,
// `completedAt`, `displayScore`) are commonly-documented start.gg Set fields
// but weren't individually re-checked live — if fetch-bracket throws a
// GraphQL "cannot query field" error on first real run, check these against
// developer.start.gg/reference/query.doc.html and adjust.
//
// Respects the 1000-objects-per-request cap by keeping perPage modest (75)
// even though nested fields here are shallow.
const { gql } = require('./client');
const TournamentEntrant = require('../../models/tournament-entrants');
const TournamentSet = require('../../models/tournament-sets');
const TournamentStanding = require('../../models/tournament-standings');
const { linkEntrantToPlayer } = require('../matching/link-players');
const { isEventFinal } = require('./completion');

const PER_PAGE = 75;

// `participants { id gamerTag player { id } }` — `participants.id` is a
// per-tournament-registration Participant record (a NEW one is created every
// time someone registers for a tournament, even the same real person), so
// it's NOT usable as a cross-tournament identity — see StartggParticipantId
// below, kept only for reference/debugging. `participants.player.id` is
// start.gg's actual account-level Player id, stable across every tournament
// that account ever registers for — verified against start.gg's own API
// docs (developer.start.gg) — and IS what's usable for tying an unresolved
// (no Fighters-Edge PlayerId) entrant's history together across events. See
// tournament-entrants.js's StartggPlayerId field and
// MicroServices/ranking-service's season power ranking, which is what
// actually needed this distinction.
const EVENT_STATE_QUERY = `
  query EventState($eventId: ID!) {
    event(id: $eventId) { id state }
  }
`;

const ENTRANTS_QUERY = `
  query EventEntrants($eventId: ID!, $page: Int!, $perPage: Int!) {
    event(id: $eventId) {
      id
      name
      entrants(query: { page: $page, perPage: $perPage }) {
        pageInfo { total totalPages }
        nodes {
          id
          participants { id gamerTag player { id } }
        }
      }
    }
  }
`;

const STANDINGS_QUERY = `
  query EventStandings($eventId: ID!, $page: Int!, $perPage: Int!) {
    event(id: $eventId) {
      id
      standings(query: { page: $page, perPage: $perPage }) {
        pageInfo { total totalPages }
        nodes {
          placement
          entrant { id name }
        }
      }
    }
  }
`;

const PHASE_GROUPS_QUERY = `
  query EventPhaseGroups($eventId: ID!) {
    event(id: $eventId) { id phaseGroups { id } }
  }
`;

const SETS_QUERY = `
  query EventSets($eventId: ID!, $page: Int!, $perPage: Int!, $filters: SetFilters) {
    event(id: $eventId) {
      id
      sets(page: $page, perPage: $perPage, sortType: STANDARD, filters: $filters) {
        pageInfo { total }
        nodes {
          id
          fullRoundText
          winnerId
          completedAt
          displayScore
          slots {
            id
            entrant { id name }
          }
        }
      }
    }
  }
`;

async function fetchAllPages(query, eventId, extractNodes, extractPageInfo) {
  const all = [];
  let page = 1;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const data = await gql(query, { eventId, page, perPage: PER_PAGE });
    const nodes = extractNodes(data) || [];
    all.push(...nodes);

    const pageInfo = extractPageInfo(data);
    if (!pageInfo || !pageInfo.totalPages || page >= pageInfo.totalPages || nodes.length === 0) break;
    page += 1;
  }
  return all;
}

// Extracted so scripts/backfill-startgg-player-id.js can re-fetch just the
// entrant nodes (with their player.id) for an already-synced tournament
// without duplicating the pagination query.
async function fetchEntrantNodes(tournamentDoc) {
  return fetchAllPages(
    ENTRANTS_QUERY,
    tournamentDoc.StartggEventId,
    (d) => d.event && d.event.entrants && d.event.entrants.nodes,
    (d) => d.event && d.event.entrants && d.event.entrants.pageInfo
  );
}

function extractStartggPlayerId(node) {
  const participant = node.participants && node.participants[0];
  return participant && participant.player && participant.player.id != null
    ? Number(participant.player.id)
    : null;
}

async function syncEntrants(tournamentDoc) {
  const entrantNodes = await fetchEntrantNodes(tournamentDoc);

  const idByStartggEntrantId = new Map();

  for (const node of entrantNodes) {
    const rawName = (node.participants && node.participants[0] && node.participants[0].gamerTag) || 'Unknown';
    const startggPlayerId = extractStartggPlayerId(node);
    const linkResult = await linkEntrantToPlayer(rawName, startggPlayerId);

    const doc = await TournamentEntrant.findOneAndUpdate(
      { TournamentId: tournamentDoc._id, StartggEntrantId: Number(node.id) },
      {
        $set: {
          TournamentId: tournamentDoc._id,
          StartggEntrantId: Number(node.id),
          StartggParticipantId: node.participants && node.participants[0] ? Number(node.participants[0].id) : null,
          StartggPlayerId: startggPlayerId,
          RawName: rawName,
          PlayerId: linkResult.playerId,
          MatchConfidence: linkResult.confidence,
          MatchMethod: linkResult.method,
        },
      },
      { upsert: true, returnDocument: 'after' }
    );

    idByStartggEntrantId.set(Number(node.id), doc._id);
  }

  return { count: entrantNodes.length, idByStartggEntrantId };
}

async function syncStandings(tournamentDoc, idByStartggEntrantId) {
  const standingNodes = await fetchAllPages(
    STANDINGS_QUERY,
    tournamentDoc.StartggEventId,
    (d) => d.event && d.event.standings && d.event.standings.nodes,
    (d) => d.event && d.event.standings && d.event.standings.pageInfo
  );

  for (const node of standingNodes) {
    if (!node.entrant) continue;
    const entrantId = idByStartggEntrantId.get(Number(node.entrant.id));
    if (!entrantId) continue; // entrant not seen in the entrants pass — skip rather than guess

    const entrantDoc = await TournamentEntrant.findById(entrantId);

    await TournamentStanding.findOneAndUpdate(
      { TournamentId: tournamentDoc._id, EntrantId: entrantId },
      {
        $set: {
          TournamentId: tournamentDoc._id,
          EntrantId: entrantId,
          PlayerId: entrantDoc ? entrantDoc.PlayerId : null,
          Placement: node.placement,
        },
      },
      { upsert: true }
    );

    if (entrantDoc) {
      entrantDoc.FinalPlacement = node.placement;
      await entrantDoc.save();
    }
  }

  return { count: standingNodes.length };
}

// The sets query only exposes pageInfo.total (verified in docs), not
// totalPages, so this uses a dedicated bounded loop rather than the generic
// fetchAllPages helper used for entrants/standings (which relies on totalPages).
//
// start.gg refuses to list past the 10,000th entry, and the biggest events (EVO)
// have more sets than that (13,318 in round 1 alone at EVO Japan 2026). Those are
// read a batch of pools at a time instead.
const MAX_LISTED = 10000;
const POOLS_PER_BATCH = 40;

async function syncSets(tournamentDoc, idByStartggEntrantId) {
  const eventId = tournamentDoc.StartggEventId;
  const first = await gql(SETS_QUERY, { eventId, page: 1, perPage: 1 });
  const total = (first.event && first.event.sets && first.event.sets.pageInfo && first.event.sets.pageInfo.total) || 0;
  if (total <= MAX_LISTED - PER_PAGE) return syncSetPages(tournamentDoc, idByStartggEntrantId);

  const data = await gql(PHASE_GROUPS_QUERY, { eventId });
  const pools = ((data.event && data.event.phaseGroups) || []).map((g) => g.id);
  console.log(`[sync] "${tournamentDoc.Name}": ${total} sets, reading its ${pools.length} pools in batches`);
  const sum = { count: 0, skippedUnidentified: 0 };
  for (let i = 0; i < pools.length; i += POOLS_PER_BATCH) {
    const phaseGroupIds = pools.slice(i, i + POOLS_PER_BATCH);
    const part = await syncSetPages(tournamentDoc, idByStartggEntrantId, { phaseGroupIds });
    sum.count += part.count;
    sum.skippedUnidentified += part.skippedUnidentified;
  }
  if (sum.count + sum.skippedUnidentified < total) {
    throw new Error(`only got ${sum.count + sum.skippedUnidentified} of ${total} sets`);
  }
  return sum;
}

async function syncSetPages(tournamentDoc, idByStartggEntrantId, filters = null) {
  let page = 1;
  let total = Infinity;
  let seen = 0;
  let skippedUnidentified = 0;
  const MAX_PAGES = 200; // 200 * 75 = 15,000 sets — generous ceiling, prevents runaway loops

  while (page <= MAX_PAGES) {
    const data = await gql(SETS_QUERY, { eventId: tournamentDoc.StartggEventId, page, perPage: PER_PAGE, filters });
    const setsBlock = data.event && data.event.sets;
    const nodes = (setsBlock && setsBlock.nodes) || [];
    if (setsBlock && setsBlock.pageInfo && typeof setsBlock.pageInfo.total === 'number') {
      total = setsBlock.pageInfo.total;
    }
    if (nodes.length === 0) break;

    for (const node of nodes) {
      // start.gg gives unplayed placeholder sets a non-numeric id
      // ("preview_1234567"), which Number() turns into NaN and Mongoose then
      // refuses to cast — killing the whole tournament's sync rather than the
      // one set. That's how "CPT 2026 World Warrior: Oceania Regional Final"
      // burned two of its three retries. A set we can't identify can't be
      // upserted idempotently anyway, so skip it and keep going.
      const startggSetId = Number(node.id);
      if (!Number.isFinite(startggSetId)) {
        skippedUnidentified += 1;
        continue;
      }

      const slot1 = node.slots && node.slots[0];
      const slot2 = node.slots && node.slots[1];
      const entrant1Id = slot1 && slot1.entrant ? idByStartggEntrantId.get(Number(slot1.entrant.id)) : null;
      const entrant2Id = slot2 && slot2.entrant ? idByStartggEntrantId.get(Number(slot2.entrant.id)) : null;
      const winnerEntrantId = node.winnerId
        ? idByStartggEntrantId.get(Number(node.winnerId))
        : null;

      const [score1, score2] = parseDisplayScore(node.displayScore);

      await TournamentSet.findOneAndUpdate(
        { TournamentId: tournamentDoc._id, StartggSetId: startggSetId },
        {
          $set: {
            TournamentId: tournamentDoc._id,
            StartggSetId: startggSetId,
            RoundText: node.fullRoundText || null,
            Entrant1Id: entrant1Id || null,
            Entrant2Id: entrant2Id || null,
            Entrant1Score: score1,
            Entrant2Score: score2,
            WinnerEntrantId: winnerEntrantId || null,
            CompletedAt: node.completedAt ? new Date(node.completedAt * 1000) : null,
          },
        },
        { upsert: true }
      );
    }

    seen += nodes.length;
    if (seen >= total) break;
    page += 1;
  }

  if (skippedUnidentified > 0) {
    console.warn(
      `[sync] "${tournamentDoc.Name}": skipped ${skippedUnidentified} set(s) with a non-numeric start.gg id ` +
      '(unplayed placeholder sets) — the rest of the bracket synced normally.'
    );
  }

  return { count: seen - skippedUnidentified, skippedUnidentified };
}

// displayScore is typically something like "2 - 0" or "W 2-0" — best-effort
// parse, falls back to [null, null] rather than guessing on unusual formats
// (DQs, walkovers, etc.).
function parseDisplayScore(displayScore) {
  if (!displayScore) return [null, null];
  const match = /(-?\d+)\D+(-?\d+)/.exec(displayScore);
  if (!match) return [null, null];
  return [Number(match[1]), Number(match[2])];
}

// People who registered early and withdrew before the event are no longer on
// start.gg's entrant list. Drop their rows so they don't count as attendees.
// Anyone who appears in a stored set or standing is kept.
async function removeWithdrawnEntrants(tournamentDoc, idByStartggEntrantId) {
  if (idByStartggEntrantId.size === 0) return 0;

  const stale = await TournamentEntrant.find(
    {
      TournamentId: tournamentDoc._id,
      Source: { $ne: 'liquipedia' },
      StartggEntrantId: { $ne: null, $nin: Array.from(idByStartggEntrantId.keys()) },
    },
    '_id'
  ).lean();
  if (stale.length === 0) return 0;

  const staleIds = stale.map((e) => e._id);
  const [in1, in2, inStandings] = await Promise.all([
    TournamentSet.distinct('Entrant1Id', { TournamentId: tournamentDoc._id, Entrant1Id: { $in: staleIds } }),
    TournamentSet.distinct('Entrant2Id', { TournamentId: tournamentDoc._id, Entrant2Id: { $in: staleIds } }),
    TournamentStanding.distinct('EntrantId', { TournamentId: tournamentDoc._id, EntrantId: { $in: staleIds } }),
  ]);
  const inUse = new Set([...in1, ...in2, ...inStandings].map(String));
  const removable = staleIds.filter((id) => !inUse.has(String(id)));
  if (removable.length === 0) return 0;

  const { deletedCount } = await TournamentEntrant.deleteMany({ _id: { $in: removable } });
  return deletedCount;
}

async function syncBracket(tournamentDoc) {
  if (!tournamentDoc.StartggEventId) {
    throw new Error(`Tournament "${tournamentDoc.Name}" has no StartggEventId — run matching first`);
  }

  // Read the state BEFORE the results: if the event finishes while we're
  // pulling, this run treats it as unfinished and the next one gets the rest.
  const stateData = await gql(EVENT_STATE_QUERY, { eventId: tournamentDoc.StartggEventId });
  if (!stateData.event) {
    throw new Error(`start.gg has no event ${tournamentDoc.StartggEventId} (deleted or hidden)`);
  }
  const final = isEventFinal({
    state: stateData.event.state,
    endDate: tournamentDoc.EndDate || tournamentDoc.EventDate,
  });

  const { count: entrantCount, idByStartggEntrantId } = await syncEntrants(tournamentDoc);
  const { count: standingCount } = await syncStandings(tournamentDoc, idByStartggEntrantId);
  const { count: setCount } = await syncSets(tournamentDoc, idByStartggEntrantId);

  const removedEntrants = final ? await removeWithdrawnEntrants(tournamentDoc, idByStartggEntrantId) : 0;

  // 'matched' keeps an unfinished tournament in Phase 3's queue for next time.
  tournamentDoc.SyncStatus = final ? 'synced' : 'matched';
  tournamentDoc.LastSyncedAt = new Date();
  tournamentDoc.EntrantCount = entrantCount;
  await tournamentDoc.save();

  return { entrantCount, standingCount, setCount, removedEntrants, final };
}

module.exports = { syncBracket, fetchEntrantNodes, extractStartggPlayerId };
