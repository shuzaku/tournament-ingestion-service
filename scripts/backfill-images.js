// One-off retroactive fix for existing Tournaments docs: image extraction
// (Liquipedia infobox `image=`, start.gg tournament `images` as fallback)
// was added to discover.js/match-tournament.js after most of the DB was
// already populated, so nothing already in Mongo has an Image set from this
// pipeline. This backfills it without re-running full discovery/matching/
// sync — for each candidate it just re-fetches the one page's wikitext (or,
// if that has no image, one lightweight start.gg query for a matched event),
// mirrors the resolved image to Cloudinary (Liquipedia blocks hotlinked <img>
// embeds — see src/utils/mirror-image-to-cloudinary.js), and sets Image to
// the resulting res.cloudinary.com URL.
//
// Cost: one Liquipedia request per tournament (rate-limited to 1/2s — see
// src/liquipedia/client.js) plus, when applying, one Cloudinary upload. A
// full run across ~3,900 tournaments takes on the order of 2+ hours. Safe to
// Ctrl+C and re-run any time: it only ever selects docs that still have no
// Image, so progress isn't lost.
//
// Usage:
//   node scripts/backfill-images.js                      # dry run, all games
//   node scripts/backfill-images.js --apply               # write, all games
//   node scripts/backfill-images.js --apply guilty-gear-strive
//   node scripts/backfill-images.js --apply --limit=200   # cap this run
require('dotenv').config();

const db = require('../src/db/connection');
const Tournaments = require('../models/tournaments');
const { getPageWikitext } = require('../src/liquipedia/client');
const { parseInfoboxFields, imageFieldToUrl } = require('../src/liquipedia/normalize');
const { gql } = require('../src/startgg/client');
const { pickBestImage } = require('../src/startgg/match-tournament');
const { resolveGameSelection } = require('../src/config/select-games');
const { mirrorImageToCloudinary } = require('../src/utils/mirror-image-to-cloudinary');

const APPLY = process.argv.includes('--apply');
const limitArg = process.argv.find((a) => a.startsWith('--limit='));
const RUN_LIMIT = limitArg ? Number(limitArg.split('=')[1]) : Infinity;
const gameArgs = process.argv.slice(2).filter((a) => !a.startsWith('--'));

const EVENT_TOURNAMENT_IMAGE_QUERY = `
  query EventTournamentImage($eventId: ID!) {
    event(id: $eventId) {
      id
      tournament {
        images {
          type
          url
        }
      }
    }
  }
`;

async function fetchStartggImage(startggEventId) {
  const data = await gql(EVENT_TOURNAMENT_IMAGE_QUERY, { eventId: startggEventId });
  const images = data.event && data.event.tournament && data.event.tournament.images;
  return pickBestImage(images);
}

async function main() {
  const games = resolveGameSelection(gameArgs);
  const sourceGames = games.map((g) => g.displayName);

  await db.connect();

  // Catches both "never set" (null/missing/empty) and "set but not yet
  // mirrored to Cloudinary" — the latter matters because this script (and
  // the live pipeline, before the Cloudinary fix) could have already saved a
  // raw Liquipedia/start.gg URL as Image. Those are exactly the ones
  // rendering as Liquipedia's hotlink-blocked placeholder right now, and a
  // plain "Image missing" filter would skip them forever since they're not
  // actually empty.
  const candidates = await Tournaments.find(
    {
      SourceGame: { $in: sourceGames },
      Image: { $not: /res\.cloudinary\.com/ },
    },
    '_id Name LiquipediaPageTitle StartggEventId SourceGame Image'
  );

  console.log(
    `[backfill-images] ${candidates.length} tournament(s) missing an Image across: ${sourceGames.join(', ')}` +
    (RUN_LIMIT !== Infinity ? ` (capped to ${RUN_LIMIT} this run)` : '')
  );
  if (!APPLY) {
    console.log('[backfill-images] DRY RUN — will fetch and report, but not write. Add --apply to write.\n');
  }

  let fromLiquipedia = 0;
  let fromStartgg = 0;
  let notFound = 0;
  let errors = 0;
  let processed = 0;

  for (const doc of candidates) {
    if (processed >= RUN_LIMIT) break;
    processed += 1;

    let imageUrl = null;
    let source = null;

    try {
      if (doc.LiquipediaPageTitle) {
        const wikitext = await getPageWikitext(doc.LiquipediaPageTitle);
        if (wikitext) {
          const fields = parseInfoboxFields(wikitext);
          if (fields) {
            imageUrl = imageFieldToUrl(fields.image);
            if (imageUrl) source = 'liquipedia';
          }
        }
      }
    } catch (err) {
      console.error(`[backfill-images] Liquipedia fetch failed for "${doc.Name}":`, err.message);
    }

    if (!imageUrl && doc.StartggEventId) {
      try {
        imageUrl = await fetchStartggImage(doc.StartggEventId);
        if (imageUrl) source = 'startgg';
      } catch (err) {
        console.error(`[backfill-images] start.gg fetch failed for "${doc.Name}":`, err.message);
      }
    }

    if (!imageUrl) {
      notFound += 1;
    } else if (!APPLY) {
      // Dry run — report where the image would come from, but don't spend a
      // Cloudinary upload on it yet.
      if (source === 'liquipedia') fromLiquipedia += 1;
      else fromStartgg += 1;
    } else {
      try {
        // Liquipedia (and possibly start.gg) block hotlinked <img> embeds —
        // mirror to Cloudinary rather than saving the raw source URL, same
        // as the live discover.js/match-tournament.js pipeline.
        const mirroredUrl = await mirrorImageToCloudinary(imageUrl, {
          publicId: doc.LiquipediaPageTitle || String(doc._id),
        });
        await Tournaments.updateOne({ _id: doc._id }, { $set: { Image: mirroredUrl } });
        if (source === 'liquipedia') fromLiquipedia += 1;
        else fromStartgg += 1;
      } catch (err) {
        errors += 1;
        console.error(`[backfill-images] failed to mirror/save "${doc.Name}":`, err.message);
      }
    }

    if (processed % 50 === 0) {
      console.log(
        `[backfill-images] ${processed}/${Math.min(candidates.length, RUN_LIMIT)} processed — ` +
        `${fromLiquipedia} liquipedia, ${fromStartgg} startgg, ${notFound} none found so far`
      );
    }
  }

  console.log('');
  console.log(`[backfill-images] done. processed: ${processed}`);
  console.log(`[backfill-images]   image found via Liquipedia: ${fromLiquipedia}`);
  console.log(`[backfill-images]   image found via start.gg fallback: ${fromStartgg}`);
  console.log(`[backfill-images]   no image available: ${notFound}`);
  if (errors) console.log(`[backfill-images]   save errors: ${errors}`);
  if (!APPLY) console.log('[backfill-images] DRY RUN — re-run with --apply to write these.');

  await db.disconnect();
}

main().catch((err) => {
  console.error('[backfill-images] failed:', err);
  process.exitCode = 1;
});
