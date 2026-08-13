// One-off retroactive fix for existing tournament-entrants docs.
//
// Root cause: entrants were only ever captured with `participants { id
// gamerTag }` — `participants.id` (stored as StartggParticipantId) is a
// per-tournament-registration record that's DIFFERENT every time the same
// real person registers for a new tournament, so it was never usable as a
// cross-tournament identity. The entrants query now also asks for
// `participants.player.id` (start.gg's stable, account-level Player id —
// see fetch-bracket.js's ENTRANTS_QUERY comment) and stores it as
// StartggPlayerId, which MicroServices/ranking-service's season power
// ranking uses to credit an unresolved (no Fighters-Edge PlayerId) entrant's
// history across multiple tournaments instead of treating every appearance
// as a stranger. This script backfills StartggPlayerId onto every
// already-synced tournament's entrants, which were all captured before this
// field existed — unlike backfill-game-id.js, this genuinely needs to
// re-hit the start.gg API (the data was never fetched, not just mis-stored).
//
// Usage:
//   node scripts/backfill-startgg-player-id.js                  # dry run — reports how many tournaments need it, no API calls
//   node scripts/backfill-startgg-player-id.js --apply           # actually re-fetches + writes
//   node scripts/backfill-startgg-player-id.js --apply --limit=50  # cap how many tournaments to process this run (resumable — re-run to continue)
require('dotenv').config();

const db = require('../src/db/connection');
const Tournaments = require('../models/tournaments');
const TournamentEntrant = require('../models/tournament-entrants');
const { fetchEntrantNodes, extractStartggPlayerId } = require('../src/startgg/fetch-bracket');

const APPLY = process.argv.includes('--apply');
const limitArg = process.argv.find((a) => a.startsWith('--limit='));
const LIMIT = limitArg ? Number(limitArg.split('=')[1]) : null;

async function main() {
  await db.connect();

  // Only tournaments that actually have start.gg-sourced entrants (StartggEntrantId
  // set) missing StartggPlayerId need re-fetching — manually-curated entrants
  // (if any ever exist) have no start.gg event to re-query anyway.
  const tournamentIds = await TournamentEntrant.distinct('TournamentId', {
    StartggEntrantId: { $ne: null },
    $or: [{ StartggPlayerId: null }, { StartggPlayerId: { $exists: false } }],
  });

  console.log(`[backfill] ${tournamentIds.length} tournament(s) have at least one entrant missing StartggPlayerId.`);

  if (!APPLY) {
    console.log('[backfill] DRY RUN — no API calls made, no writes. Re-run with --apply to actually backfill.');
    await db.disconnect();
    return;
  }

  const idsToProcess = LIMIT ? tournamentIds.slice(0, LIMIT) : tournamentIds;
  console.log(`[backfill] processing ${idsToProcess.length} tournament(s)${LIMIT ? ` (--limit=${LIMIT})` : ''}...\n`);

  let tournamentsProcessed = 0;
  let tournamentsFailed = 0;
  let entrantsUpdated = 0;
  let entrantsUnmatched = 0; // node returned but no local TournamentEntrant found for its StartggEntrantId

  for (const tournamentId of idsToProcess) {
    const tournamentDoc = await Tournaments.findById(tournamentId, '_id Name StartggEventId').lean();
    if (!tournamentDoc || !tournamentDoc.StartggEventId) {
      console.warn(`[backfill] skipping ${tournamentId} — no Tournament doc or no StartggEventId`);
      tournamentsFailed += 1;
      continue;
    }

    try {
      const nodes = await fetchEntrantNodes(tournamentDoc);

      for (const node of nodes) {
        const startggPlayerId = extractStartggPlayerId(node);
        if (startggPlayerId == null) continue; // this entrant genuinely has no linked start.gg Player (e.g. a guest/unregistered slot) — nothing to backfill

        const res = await TournamentEntrant.updateOne(
          { TournamentId: tournamentDoc._id, StartggEntrantId: Number(node.id) },
          { $set: { StartggPlayerId: startggPlayerId } }
        );
        if (res.matchedCount === 0 && res.n === 0) {
          entrantsUnmatched += 1;
        } else if ((res.modifiedCount || res.nModified || 0) > 0) {
          entrantsUpdated += 1;
        }
      }

      tournamentsProcessed += 1;
      if (tournamentsProcessed % 25 === 0) {
        console.log(`[backfill] ...${tournamentsProcessed}/${idsToProcess.length} tournaments done (${entrantsUpdated} entrants updated so far)`);
      }
    } catch (err) {
      console.warn(`[backfill] failed on "${tournamentDoc.Name}" (${tournamentId}): ${err.message}`);
      tournamentsFailed += 1;
    }
  }

  console.log('');
  console.log(`[backfill] tournaments processed: ${tournamentsProcessed}`);
  console.log(`[backfill] tournaments failed (network/API error, skipped): ${tournamentsFailed}`);
  console.log(`[backfill] entrants updated with a StartggPlayerId: ${entrantsUpdated}`);
  if (entrantsUnmatched > 0) {
    console.log(`[backfill] entrant nodes with no matching local TournamentEntrant doc: ${entrantsUnmatched} (bracket likely changed since original sync)`);
  }
  if (LIMIT && tournamentIds.length > LIMIT) {
    console.log(`[backfill] ${tournamentIds.length - idsToProcess.length} tournament(s) still remaining — re-run this script to continue (it only picks up ones still missing StartggPlayerId).`);
  }

  await db.disconnect();
}

main().catch((err) => {
  console.error('[backfill] failed:', err);
  process.exitCode = 1;
});
