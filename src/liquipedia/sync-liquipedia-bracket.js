// Writes Liquipedia-sourced entrants / sets / standings for a tournament that
// the start.gg path could never reach (no matched event).
//
// Mirrors the shape of startgg/fetch-bracket.js so both sources land in the
// same collections, but keys everything on Source + SourceKey instead of
// start.gg ids — see models/tournament-sets.js and scripts/migrate-source-keys.js.
//
// Rules of engagement:
//  - Never creates Players. Unmatched entrants get PlayerId: null and are
//    flagged for review, same policy as the start.gg path.
//  - Never touches rows written by the start.gg sync: every upsert filter is
//    scoped to Source: 'liquipedia'.
//  - Only writes standings whose name is present in the wikitext. Pages that
//    let Liquipedia resolve placements from subpages via LPDB leave the
//    {{Opponent}} stubs nameless; those are counted and reported, not guessed.

const TournamentEntrant = require('../../models/tournament-entrants');
const TournamentSet = require('../../models/tournament-sets');
const TournamentStanding = require('../../models/tournament-standings');
const { linkEntrantToPlayer } = require('../matching/link-players');
const { collectFromLiquipedia, toDbShape, urlToPageTitle } = require('./fetch-liquipedia-bracket');
const { derivePlacements, mergePlacements } = require('./derive-placements');

const SOURCE = 'liquipedia';

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function upsertEntrants(tournamentDoc, entrants) {
  const idByKey = new Map();
  let linked = 0;

  for (const e of entrants) {
    const link = await linkEntrantToPlayer(e.RawName);
    if (link.playerId) linked += 1;

    const doc = await TournamentEntrant.findOneAndUpdate(
      { TournamentId: tournamentDoc._id, Source: SOURCE, SourceKey: e.key },
      {
        $set: {
          TournamentId: tournamentDoc._id,
          Source: SOURCE,
          SourceKey: e.key,
          RawName: e.RawName,
          PlayerId: link.playerId,
          MatchConfidence: link.confidence,
          MatchMethod: link.method,
        },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    );

    idByKey.set(e.key, doc._id);
  }

  return { count: entrants.length, linked, idByKey };
}

async function upsertSets(tournamentDoc, sets, idByKey) {
  let written = 0;

  for (const s of sets) {
    const entrant1Id = s.Entrant1Key ? idByKey.get(s.Entrant1Key) : null;
    const entrant2Id = s.Entrant2Key ? idByKey.get(s.Entrant2Key) : null;
    const winnerId = s.WinnerEntrantKey ? idByKey.get(s.WinnerEntrantKey) : null;

    // A set with neither side resolvable carries no information.
    if (!entrant1Id && !entrant2Id) continue;

    await TournamentSet.findOneAndUpdate(
      { TournamentId: tournamentDoc._id, Source: SOURCE, SourceKey: s.SourceKey },
      {
        $set: {
          TournamentId: tournamentDoc._id,
          Source: SOURCE,
          SourceKey: s.SourceKey,
          PhaseName: s.PhaseName || null,
          RoundText: s.RoundText || null,
          Entrant1Id: entrant1Id || null,
          Entrant2Id: entrant2Id || null,
          Entrant1Score: s.Entrant1Score ?? null,
          Entrant2Score: s.Entrant2Score ?? null,
          WinnerEntrantId: winnerId || null,
          CompletedAt: parseWikiDate(s.CompletedAt),
        },
      },
      { upsert: true, setDefaultsOnInsert: true }
    );
    written += 1;
  }

  return { count: written, skipped: sets.length - written };
}

// Liquipedia dates look like "2026-03-11 11:30" (timezone stripped upstream by
// the parser). Anything unparseable becomes null rather than an Invalid Date.
function parseWikiDate(raw) {
  if (!raw) return null;
  const d = new Date(String(raw).replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? null : d;
}

async function upsertStandings(tournamentDoc, standings, idByKey) {
  let written = 0;
  let unnamed = 0;

  for (const s of standings) {
    if (!s.EntrantKey) { unnamed += 1; continue; }
    const entrantId = idByKey.get(s.EntrantKey);
    // Placement for someone who never appears in a bracket we parsed — skip
    // rather than invent an entrant row for them.
    if (!entrantId) { unnamed += 1; continue; }

    const entrantDoc = await TournamentEntrant.findById(entrantId);

    await TournamentStanding.findOneAndUpdate(
      { TournamentId: tournamentDoc._id, EntrantId: entrantId },
      {
        $set: {
          TournamentId: tournamentDoc._id,
          EntrantId: entrantId,
          PlayerId: entrantDoc ? entrantDoc.PlayerId : null,
          Placement: s.Placement,
          PrizeAmount: s.PrizeAmount == null ? null : s.PrizeAmount,
          Source: s.Source === 'derived' ? 'derived' : 'prize-pool',
          PlacementConfidence: s.Confidence || null,
        },
      },
      { upsert: true, setDefaultsOnInsert: true }
    );

    if (entrantDoc) {
      entrantDoc.FinalPlacement = s.Placement;
      await entrantDoc.save();
    }
    written += 1;
  }

  return { count: written, unnamed };
}

/**
 * @param {object} tournamentDoc  a mongoose Tournaments doc
 * @param {{ commit?: boolean, maxSubpages?: number }} options
 */
async function syncFromLiquipedia(tournamentDoc, options = {}) {
  const commit = options.commit === true;
  const pageTitle = tournamentDoc.LiquipediaPageTitle || urlToPageTitle(tournamentDoc.LiquipediaUrl);

  if (!pageTitle) {
    return { ok: false, error: 'no Liquipedia page title or URL on the tournament' };
  }

  // Any tournament whose Liquipedia page lives UNDER this one is a separate
  // event (Last Chance Qualifiers, regional stages) with its own record and its
  // own data. Hand those to the crawler as no-go prefixes so this tournament
  // doesn't absorb their brackets.
  const Tournaments = require('../../models/tournaments');
  const subTournaments = await Tournaments.find(
    { _id: { $ne: tournamentDoc._id }, LiquipediaPageTitle: new RegExp(`^${escapeRegExp(pageTitle)}/`) },
    'LiquipediaPageTitle'
  ).lean();
  const excludePrefixes = subTournaments.map((t) => t.LiquipediaPageTitle).filter(Boolean);

  const collected = await collectFromLiquipedia(pageTitle, {
    maxSubpages: options.maxSubpages,
    excludePrefixes,
  });
  if (collected.error) {
    return { ok: false, pageTitle, requests: collected.requests, error: collected.error };
  }

  const shaped = toDbShape(collected);

  // Liquipedia leaves the top placements nameless whenever the prize pool
  // resolves them from bracket subpages via LPDB — which is precisely the
  // placements worth having. Fill those from the bracket where it can be done
  // safely; derive-placements.js refuses rather than guessing.
  const derivation = derivePlacements(shaped.sets);
  const standings = mergePlacements(shaped.standings, derivation.placements);

  // Count what would ACTUALLY be written, applying the same rules the upserts
  // use — a standing needs a resolvable entrant, a set needs at least one side.
  const entrantKeys = new Set(shaped.entrants.map((e) => e.key));
  const writableSets = shaped.sets.filter((s) => entrantKeys.has(s.Entrant1Key) || entrantKeys.has(s.Entrant2Key));
  const writableStandings = standings.filter((s) => s.EntrantKey && entrantKeys.has(s.EntrantKey));

  const summary = {
    ok: true,
    pageTitle,
    requests: collected.requests,
    pagesScanned: collected.pagesScanned.length,
    entrants: shaped.entrants.length,
    sets: writableSets.length,
    standings: writableStandings.length,
    standingsDerived: writableStandings.filter((s) => s.Source === 'derived').length,
    hasChampion: writableStandings.some((s) => s.Placement === 1),
    derivationNote: derivation.meta.reason,
    standingsUnnamed: standings.length - writableStandings.length,
    committed: commit,
  };

  if (!commit) return summary;

  // Re-sync: clear this pipeline's previous rows so stale ones (e.g. sets
  // scraped from a sub-tournament before excludePrefixes existed) don't linger.
  //
  // Ordering matters twice over:
  //  - AFTER the crawl, so a network failure can't leave the tournament empty
  //    (that's how an interrupted repair wiped Esports World Cup/2024/T8);
  //  - BEFORE the empty-result check, because "the correct content is nothing"
  //    is exactly the case that needs stale rows removed. Returning early first
  //    left four Road to EVO events holding 100% sub-tournament data.
  if (options.purgeFirst) {
    await TournamentStanding.deleteMany({ TournamentId: tournamentDoc._id });
    await TournamentSet.deleteMany({ TournamentId: tournamentDoc._id, Source: SOURCE });
    await TournamentEntrant.deleteMany({ TournamentId: tournamentDoc._id, Source: SOURCE });
  }

  if (shaped.entrants.length === 0) {
    return { ...summary, error: 'nothing to write (no entrants parsed)' };
  }

  const e = await upsertEntrants(tournamentDoc, shaped.entrants);
  const s = await upsertSets(tournamentDoc, shaped.sets, e.idByKey);
  const st = await upsertStandings(tournamentDoc, standings, e.idByKey);

  // Deliberately NOT set to 'synced' — that status means "matched to a start.gg
  // event and pulled from there". A distinct value keeps the two provenances
  // legible, and keeps these tournaments out of the start.gg retry sweep.
  tournamentDoc.SyncStatus = 'liquipedia-synced';
  tournamentDoc.LastSyncedAt = new Date();
  if (!tournamentDoc.EntrantCount) tournamentDoc.EntrantCount = e.count;
  await tournamentDoc.save();

  return {
    ...summary,
    wroteEntrants: e.count,
    linkedPlayers: e.linked,
    wroteSets: s.count,
    skippedSets: s.skipped,
    wroteStandings: st.count,
    skippedStandings: st.unnamed,
  };
}

module.exports = { syncFromLiquipedia };
