// Phase 2 — matches a discovered (Liquipedia) tournament to its start.gg
// tournament/event.
//
// Fast path: Liquipedia's {{Infobox league}} sometimes has a `startgg=` field
// with the tournament/event slug. IMPORTANT (found during a real GGST run,
// Aug 2026): Liquipedia editors don't consistently include the "tournament/"
// prefix — some pages have `startgg=tournament/evo-2026/event/invincible-vs`
// (full form) but others have `startgg=texas-showdown-2025/event/guilty-gear-
// strive` (prefix omitted, verified live on Texas Showdown/2025/GGST).
// extractSlug() normalizes both forms. Getting this wrong silently pushed
// every short-form tournament into the much weaker fuzzy fallback below.
//
// Fallback path: query start.gg tournaments for the game's videogame ID,
// scoped to a date window around the Liquipedia tournament's EventDate, then
// fuzzy-match on name among that (small) result set. The date-window filter
// (`afterDate`/`beforeDate` on TournamentPageFilter) is confirmed against the
// live schema (smashgg-schema.netlify.app/reference/tournamentpagefilter.doc,
// Aug 2026) — earlier versions of this file paginated the game's *entire*
// tournament history sorted oldest-first and gave up after 1000 results,
// which for a game with years of history (GGST: 650 Liquipedia tournaments
// just for this one game) meant anything not from the earliest ~1-2 years
// was structurally unreachable. Scoping by date fixes both match quality and
// the request volume that was triggering 429s during a real run.
const stringSimilarity = require('string-similarity');
const { gql } = require('./client');
const Tournaments = require('../../models/tournaments');
const { mirrorImageToCloudinary } = require('../utils/mirror-image-to-cloudinary');
const { pickEvent, isQualifierName } = require('./pick-event');

const EVENT_FIELDS = 'id name slug startAt numEntrants videogame { id name }';

const EVENT_BY_SLUG_QUERY = `
  query GetEventBySlug($slug: String, $videogameId: [ID]) {
    event(slug: $slug) {
      ${EVENT_FIELDS}
      tournament {
        id
        name
        images {
          type
          url
        }
        events(filter: { videogameId: $videogameId }) { ${EVENT_FIELDS} }
      }
    }
  }
`;

const EVENTS_BY_TOURNAMENT_QUERY = `
  query TournamentEvents($tourneySlug: String, $videogameId: [ID]!) {
    tournament(slug: $tourneySlug) {
      id
      name
      images {
        type
        url
      }
      events(filter: { videogameId: $videogameId }) { ${EVENT_FIELDS} }
    }
  }
`;

const TOURNAMENTS_BY_VIDEOGAME_QUERY = `
  query TournamentsByVideogame($perPage: Int!, $page: Int!, $videogameId: ID!, $afterDate: Timestamp, $beforeDate: Timestamp) {
    tournaments(query: {
      perPage: $perPage
      page: $page
      sortBy: "startAt asc"
      filter: { videogameIds: [$videogameId], afterDate: $afterDate, beforeDate: $beforeDate }
    }) {
      pageInfo { total totalPages }
      nodes {
        id
        name
        slug
        startAt
        endAt
        images {
          type
          url
        }
      }
    }
  }
`;

// start.gg's Image.type is a free-form string (not a documented enum) —
// "profile" is the closest thing to a square logo, so prefer it; fall back
// to whatever else is available (typically "banner") rather than requiring
// an exact type match.
const IMAGE_TYPE_PRIORITY = ['profile', 'portrait', 'square', 'banner'];
function pickBestImage(images) {
  if (!images || !images.length) return null;
  for (const type of IMAGE_TYPE_PRIORITY) {
    const found = images.find((img) => img && img.type === type && img.url);
    if (found) return found.url;
  }
  const first = images.find((img) => img && img.url);
  return first ? first.url : null;
}

// A Last Chance Qualifier is a SEPARATE competition from the main event it
// feeds, but its start.gg tournament is usually named after that main event
// ("Esports World Cup 2026: Street Fighter 6 - LCQ") and runs days before it.
// Name similarity therefore scores it as an excellent match for the main
// event's Liquipedia page, and the date window happily accepts it — which is
// how Esports World Cup 2024, 2025 AND 2026 all ended up with their main SF6
// records bound to their LCQ's start.gg tournament, serving qualifier brackets
// as the main event. Main events that aren't on start.gg at all (invite-only
// after the LCQ, as EWC runs it) have no correct candidate to lose to, so
// nothing else stops this.
//
// Qualifier-ness has to agree on both sides before a candidate is eligible.
// Refuse rather than guess, the same way derive-placements.js does.
//
// Deliberately narrow: ONLY "last chance"/"LCQ", never a bare "qualifier".
// Measured against the live collection, including "qualifier" rejected 96 of
// 2867 bound records and 78 of those were correct matches — start.gg event
// names very commonly carry "qualifier" to mean "this event awards qualifying
// slots" (e.g. Brussels Challenge's "…-swc-2026-master-2-and-ewc-qualifier-2-
// slots", Clash of the Olympians' "…-gold-qualifier"), which says nothing
// about the event being a last-chance bracket. Narrowing to LCQ/last-chance
// keeps the EWC-class bug caught without unmatching legitimate events.
// (isQualifierName itself is in pick-event.js.)

const NAME_MATCH_THRESHOLD = 0.6;
const SAME_NAME = 0.85; // close enough to allow a wider gap in player counts
const MAX_FALLBACK_PAGES = 20; // safety cap even with date scoping — 20 pages * 50/page = 1000 tournaments
const DATE_WINDOW_DAYS = 30; // +/- window around EventDate when it's known
const MAX_NAME_CANDIDATES = 5; // closest names to look inside for the right event
const NO_DATE_FALLBACK_PAGES = 3; // much tighter cap when we have no date to scope by, to limit damage from an unscoped scan

// Extracts and normalizes a start.gg slug from a Liquipedia `startgg=` field.
// Handles the full form ("tournament/evo-2026/event/invincible-vs"), the
// prefix-omitted form Liquipedia editors commonly use instead
// ("texas-showdown-2025/event/guilty-gear-strive" — verified live), and
// tolerates a full URL being pasted in instead of a bare slug.
//
// Also accepts refs that name only the TOURNAMENT, with no /event/ segment —
// "tournament/<t>/details", "tournament/<t>/", or bare "tournament/<t>".
// These used to return null, which skipped the authoritative ref path entirely
// and left fuzzy name matching to guess; measured on the live collection, 29
// tournaments were mis-bound that way, most of them to an adjacent event in the
// same series. The event is still recoverable from a tournament-only slug via
// EVENTS_BY_TOURNAMENT_QUERY, which the fuzzy path already does.
//
// Returns either "tournament/<t>/event/<e>" or "tournament/<t>"; callers must
// handle both (see matchViaStartggRef).
function extractSlug(rawRef) {
  if (!rawRef) return null;
  const trimmed = String(rawRef).trim();
  if (!trimmed) return null;

  // Event forms first — they're more specific, and preferred when present.
  const full = /tournament\/[^/?#\s]+\/event\/[^/?#\s]+/.exec(trimmed);
  if (full) return full[0];

  const short = /^([^/?#\s]+)\/event\/([^/?#\s]+)/.exec(trimmed);
  if (short) return `tournament/${short[1]}/event/${short[2]}`;

  // Tournament-only. Strip a pasted URL prefix and any query/hash, then take
  // the tournament segment — everything after it ("/details", "/overview", a
  // trailing slash) is non-identifying. The literal "tournament/" prefix is
  // required deliberately: without it an arbitrary string would be accepted as
  // a slug.
  const withoutHost = trimmed
    .replace(/^https?:\/\//i, '')
    .replace(/^(www\.)?(start|smash)\.gg\//i, '')
    .split(/[?#]/)[0];
  const tourneyOnly = /(?:^|\/)tournament\/([^/?#\s]+)/.exec(withoutHost);
  if (tourneyOnly) return `tournament/${tourneyOnly[1]}`;

  return null;
}

async function matchViaStartggRef(tournamentDoc, videogameId) {
  const slug = extractSlug(tournamentDoc.LiquipediaStartggRef);
  if (!slug) return null;

  // A tournament-only ref ("tournament/<t>", from a "/details" or bare link)
  // can't be looked up as an event — resolve the event for our game the same
  // way the fuzzy path does once it has picked a tournament.
  if (!slug.includes('/event/')) {
    if (!videogameId) {
      console.warn(`[match] tournament-only ref "${slug}" on "${tournamentDoc.Name}" needs a videogameId to resolve an event — skipping`);
      return null;
    }

    const tourneyData = await gql(EVENTS_BY_TOURNAMENT_QUERY, {
      tourneySlug: slug,
      videogameId: [videogameId],
    });
    const tourney = tourneyData.tournament;
    if (!tourney) {
      console.warn(`[match] startgg ref "${slug}" on "${tournamentDoc.Name}" didn't resolve to a real tournament`);
      return null;
    }

    const events = tourney.events || [];
    if (events.length === 0) {
      console.warn(`[match] "${slug}" has no event for videogame ${videogameId} ("${tournamentDoc.Name}") — leaving unmatched rather than guessing`);
      return null;
    }
    const { event, unsure } = pickEvent(tournamentDoc, events, null, videogameId);
    if (!event) {
      console.warn(`[match] "${slug}" has no event at the right time for "${tournamentDoc.Name}" — the wiki link is probably for another tournament`);
      return null;
    }
    if (unsure) warnUnsure(slug, events, event);

    return {
      method: 'startgg-ref-tournament',
      startggEventId: Number(event.id),
      startggId: Number(tourney.id),
      startggSlug: event.slug || slug,
      confidence: 1,
      imageUrl: pickBestImage(tourney.images),
    };
  }

  const data = await gql(EVENT_BY_SLUG_QUERY, { slug, videogameId: videogameId ? [videogameId] : [] });
  if (!data.event) {
    console.warn(`[match] startgg ref "${slug}" on "${tournamentDoc.Name}" didn't resolve to a real event`);
    return null;
  }

  const tourney = data.event.tournament;
  // Without a videogame id the filter is empty, so these would be every game's.
  const sameGame = (videogameId && tourney && tourney.events) || [];
  const { event, problem } = pickEvent(tournamentDoc, sameGame, data.event, videogameId);
  if (problem) {
    console.warn(
      `[match] "${tournamentDoc.Name}" links to "${data.event.name}" but ${problem} — ` +
      (event ? `using "${event.name}" instead` : 'ignoring the link')
    );
  }
  if (!event) return null;

  return {
    method: 'startgg-ref',
    startggEventId: Number(event.id),
    startggId: tourney ? Number(tourney.id) : null,
    startggSlug: event === data.event ? slug : event.slug,
    confidence: 1,
    imageUrl: pickBestImage(tourney && tourney.images),
  };
}

function warnUnsure(where, events, event) {
  console.warn(
    `[match] "${where}" has ${events.length} events for this game — ` +
    `defaulting to event ${event.id} ("${event.name}"), verify manually.`
  );
}

async function matchViaFuzzySearch(tournamentDoc, videogameId) {
  if (!videogameId) return null;

  let afterDate;
  let beforeDate;
  let maxPages = MAX_FALLBACK_PAGES;

  if (tournamentDoc.EventDate) {
    const eventSeconds = Math.floor(tournamentDoc.EventDate.getTime() / 1000);
    const windowSeconds = DATE_WINDOW_DAYS * 86400;
    afterDate = eventSeconds - windowSeconds;
    beforeDate = eventSeconds + windowSeconds;
  } else {
    // No known date to scope by — this is rare (Infobox league had no sdate)
    // but without a date filter an unscoped scan is exactly the bug this
    // rewrite fixes, so cap it hard rather than walking up to 1000 tournaments.
    maxPages = NO_DATE_FALLBACK_PAGES;
    console.warn(`[match] "${tournamentDoc.Name}" has no EventDate — fuzzy search is unscoped, capped at ${maxPages} pages.`);
  }

  // Judge the doc's qualifier-ness from its Liquipedia page title first — it's
  // the authoritative "…/SF6" vs "…/SF6/Last Chance Qualifier" distinction.
  // Name is the fallback for docs that predate page-title capture.
  const docIsQualifier = isQualifierName(
    tournamentDoc.LiquipediaPageTitle || tournamentDoc.Name
  );

  const candidates = [];
  let rejectedForQualifierMismatch = 0;
  for (let page = 1; page <= maxPages; page += 1) {
    const data = await gql(TOURNAMENTS_BY_VIDEOGAME_QUERY, { perPage: 50, page, videogameId, afterDate, beforeDate });
    const nodes = (data.tournaments && data.tournaments.nodes) || [];
    if (nodes.length === 0) break;

    nodes.forEach((candidate) => {
      // Never let a qualifier match a main event, or vice versa.
      if (isQualifierName(candidate.name) !== docIsQualifier) {
        rejectedForQualifierMismatch += 1;
        return;
      }

      const similarity = stringSimilarity.compareTwoStrings(
        (tournamentDoc.Name || '').toLowerCase(),
        (candidate.name || '').toLowerCase()
      );

      let dateScore = 0;
      if (tournamentDoc.EventDate && candidate.startAt) {
        const days = Math.abs(tournamentDoc.EventDate.getTime() / 1000 - candidate.startAt) / 86400;
        dateScore = days <= 3 ? 1 : days <= 14 ? 0.5 : 0;
      }

      const score = similarity * 0.7 + dateScore * 0.3;
      if (similarity >= NAME_MATCH_THRESHOLD) candidates.push({ candidate, score, similarity });
    });

    const totalPages = data.tournaments && data.tournaments.pageInfo && data.tournaments.pageInfo.totalPages;
    if (!totalPages || page >= totalPages) break;
  }

  if (candidates.length === 0) {
    if (rejectedForQualifierMismatch > 0) {
      console.warn(
        `[match] no match for "${tournamentDoc.Name}" — rejected ${rejectedForQualifierMismatch} ` +
        `candidate(s) for qualifier mismatch (doc is ${docIsQualifier ? '' : 'not '}a qualifier). ` +
        'Leaving it unmatched is correct if the main event was never on start.gg.'
      );
    }
    return null;
  }

  // The closest name can still be last week's tournament, so look inside the
  // closest few for an event of the right game on the right date.
  candidates.sort((x, y) => y.score - x.score);
  for (const { candidate, score, similarity } of candidates.slice(0, MAX_NAME_CANDIDATES)) {
    const eventsData = await gql(EVENTS_BY_TOURNAMENT_QUERY, {
      tourneySlug: candidate.slug,
      videogameId: [videogameId],
    });
    const events = (eventsData.tournament && eventsData.tournament.events) || [];
    const { event, unsure, problem } = pickEvent(tournamentDoc, events, null, videogameId, true, similarity >= SAME_NAME);
    if (!event && problem) console.warn(`[match] "${tournamentDoc.Name}" is not "${candidate.name}" — ${problem}`);
    if (event) {
      if (unsure) warnUnsure(candidate.name, events, event);
      return {
        method: 'fuzzy',
        startggEventId: Number(event.id),
        startggId: Number(candidate.id),
        startggSlug: candidate.slug,
        confidence: score,
        imageUrl: pickBestImage(candidate.images),
      };
    }
  }

  return null;
}

async function matchTournament(tournamentDoc, videogameId) {
  try {
    const viaRef = await matchViaStartggRef(tournamentDoc, videogameId);
    if (viaRef) return viaRef;
  } catch (err) {
    console.error(`[match] startgg-ref lookup failed for "${tournamentDoc.Name}":`, err.message);
  }

  try {
    return await matchViaFuzzySearch(tournamentDoc, videogameId);
  } catch (err) {
    console.error(`[match] fuzzy search failed for "${tournamentDoc.Name}":`, err.message);
    return null;
  }
}

// Upcoming tournaments often reach the wiki before start.gg, so a failed match
// is tried again each run until this long after the event.
const RETRY_DAYS = 30;

/** Which tournaments to look for on start.gg. */
function toMatchFilter(now = new Date()) {
  return {
    $or: [
      { SyncStatus: 'discovered' },
      { SyncStatus: 'unmatched', EventDate: { $gte: new Date(now.getTime() - RETRY_DAYS * 86400000) } },
    ],
  };
}

// `gameConfigsByDisplayName` also determines scope: only tournaments whose
// SourceGame is a key in this map get matched. This matters when running a
// subset of games (e.g. `npm start -- guilty-gear-strive`) — without this
// scoping, a blind `find({ SyncStatus: 'discovered' })` would also pick up
// already-discovered tournaments for OTHER games left over from a prior
// broader run and try to match them with no videogameId.
async function matchAllDiscovered(gameConfigsByDisplayName) {
  const sourceGames = Array.from(gameConfigsByDisplayName.keys());
  const discovered = await Tournaments.find({ ...toMatchFilter(), SourceGame: { $in: sourceGames } });
  const results = { matched: 0, unmatched: 0, errors: 0 };

  for (const doc of discovered) {
    const gameConfig = gameConfigsByDisplayName.get(doc.SourceGame);
    const videogameId = gameConfig ? gameConfig.startggVideogameId : null;

    let match = await matchTournament(doc, videogameId);

    // One event's results belong to one tournament.
    const owner = match && await Tournaments.findOne(
      { StartggEventId: match.startggEventId, _id: { $ne: doc._id } }, 'Name LiquipediaPageTitle'
    ).lean();
    if (owner) {
      console.warn(`[match] "${doc.LiquipediaPageTitle || doc.Name}" matches event ${match.startggEventId}, which "${owner.LiquipediaPageTitle || owner.Name}" already has — leaving it unmatched`);
      match = null;
    }

    if (match) {
      doc.StartggId = match.startggId;
      doc.StartggEventId = match.startggEventId;
      doc.StartggSlug = match.startggSlug;
      doc.SyncStatus = 'matched';
      // Liquipedia's image (set during discovery) takes priority when present —
      // start.gg's is just a fallback for pages whose infobox had no `image=`.
      // Mirrored to Cloudinary same as the Liquipedia path — start.gg's CDN
      // isn't confirmed hotlink-safe either, and mirroring keeps both sources
      // consistent.
      if (!doc.Image && match.imageUrl) {
        try {
          const mirroredUrl = await mirrorImageToCloudinary(match.imageUrl, {
            publicId: doc.LiquipediaPageTitle,
          });
          if (mirroredUrl) doc.Image = mirroredUrl;
        } catch (err) {
          console.warn(
            `[match] failed to mirror start.gg image for "${doc.Name}" to Cloudinary — leaving Image unset:`,
            err.message
          );
        }
      }
      await doc.save();
      results.matched += 1;
    } else {
      doc.SyncStatus = 'unmatched';
      await doc.save();
      results.unmatched += 1;
      console.warn(`[match] no confident start.gg match for "${doc.Name}" (${doc.LiquipediaUrl})`);
    }
  }

  return results;
}

module.exports = { matchTournament, matchAllDiscovered, toMatchFilter, extractSlug, pickBestImage, isQualifierName };
