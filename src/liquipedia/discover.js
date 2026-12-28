// Phase 1 — Liquipedia discovery.
//
// For each configured game: walk Category:<Game> Competitions for the list of
// tournament page titles, fetch each page's wikitext, parse its Infobox league,
// and upsert into the Tournaments collection with SyncStatus: 'discovered'
// (or leave alone if it's already further along, e.g. 'matched'/'synced' from
// a previous run — discovery should never regress sync progress).
const { getAllCategoryMembers, eachPageWikitext } = require('./client');
const { normalizeTournamentPage } = require('./normalize');
const Tournaments = require('../../models/tournaments');
const { resolveGameDoc } = require('../matching/resolve-game-doc');
const { mirrorImageToCloudinary, isAlreadyMirrored } = require('../utils/mirror-image-to-cloudinary');

// Ignore subpages that clearly aren't the tournament's own overview page
// (e.g. "<Tournament>/Bracket", "<Tournament>/Round 1 Pools") — those are
// transcluded detail pages without their own Infobox league, and would only
// waste requests.
const SUBPAGE_SUFFIXES = [
  '/Bracket', '/Group Stage', '/Pools', '/Qualifier', '/Results',
  '/Standings', '/Statistics', '/Prize Pool',
];

function looksLikeDetailSubpage(pageTitle) {
  return SUBPAGE_SUFFIXES.some((suffix) => pageTitle.includes(suffix));
}

async function discoverGame(gameConfig, { onTournament } = {}) {
  // Resolve once per game (not once per tournament page) — Games.findOne was
  // previously called inside the per-page loop, which was both wasteful and
  // (via an exact-only Title match) silently failed for any game whose
  // Games.Title doesn't byte-for-byte match Liquipedia's title formatting.
  const gameMatch = await resolveGameDoc(gameConfig.displayName);
  if (!gameMatch) {
    console.warn(
      `[discover] could not resolve a Games doc for "${gameConfig.displayName}" — ` +
      `tournaments for this game will be discovered without Games/GameId set. ` +
      `Run scripts/backfill-game-id.js to investigate/fix once a Games entry exists.`
    );
  } else if (gameMatch.method !== 'exact') {
    console.log(
      `[discover] resolved "${gameConfig.displayName}" -> Games "${gameMatch.title}" ` +
      `via ${gameMatch.method} match (not exact) — verify this is the right game.`
    );
  }

  const category = `${gameConfig.liquipediaTitle} Competitions`;
  let pageTitles;
  try {
    pageTitles = await getAllCategoryMembers(category);
  } catch (err) {
    console.error(`[discover] failed to list category "${category}":`, err.message);
    return { game: gameConfig.key, category, found: 0, upserted: 0, errors: [err.message] };
  }

  if (pageTitles.length === 0) {
    console.warn(
      `[discover] Category:${category} returned 0 pages — the liquipediaTitle for ` +
      `"${gameConfig.displayName}" in src/config/games.js may be wrong. Verify against ` +
      `liquipedia.net/fighters/${encodeURIComponent(gameConfig.liquipediaTitle)} before assuming ` +
      `this game genuinely has no tournaments.`
    );
  }

  const candidates = pageTitles.filter((t) => !looksLikeDetailSubpage(t));

  let upserted = 0;
  const errors = [];

  for await (const [pageTitle, wikitext, readError] of eachPageWikitext(candidates)) {
    try {
      if (readError) throw readError;
      if (!wikitext) {
        errors.push(`${pageTitle}: no wikitext returned`);
        continue;
      }

      const normalized = normalizeTournamentPage(pageTitle, wikitext, gameConfig);
      if (!normalized) {
        errors.push(`${pageTitle}: no Infobox league found (likely not a tournament overview page)`);
        continue;
      }

      await upsertDiscoveredTournament(normalized, gameConfig, gameMatch);
      upserted += 1;
      if (onTournament) onTournament(normalized);
    } catch (err) {
      errors.push(`${pageTitle}: ${err.message}`);
      console.error(`[discover] error processing ${pageTitle}:`, err.message);
    }
  }

  return { game: gameConfig.key, category, found: candidates.length, upserted, errors };
}

// Upserts a discovered tournament without clobbering sync progress from a
// later phase — if the tournament already exists and has moved past
// 'discovered', only refresh descriptive fields, not SyncStatus. `gameMatch`
// (from resolveGameDoc, resolved once per game in discoverGame) IS refreshed
// on every pass regardless of status — it was previously only set at insert
// time, which is why most existing tournaments ended up with an empty
// Games array and no way to recover it short of a backfill.
async function upsertDiscoveredTournament(normalized, gameConfig, gameMatch) {
  const existing = await Tournaments.findOne({ LiquipediaPageTitle: normalized.LiquipediaPageTitle });

  const setFields = {
    Name: normalized.Name,
    LiquipediaUrl: normalized.LiquipediaUrl,
    LiquipediaStartggRef: normalized.LiquipediaStartggRef,
    SourceGame: normalized.SourceGame,
    EventDate: normalized.EventDate,
    EndDate: normalized.EndDate,
    Location: normalized.Location,
    PrizePool: normalized.PrizePool,
    EntrantCount: normalized.EntrantCount,
    Tier: normalized.Tier,
  };
  // Only set Image when Liquipedia actually has one — discovery re-runs on
  // every pass, and unconditionally $set-ing a null here would blank out an
  // Image that Phase 2 matching (start.gg) already found for a page with no
  // `image=` field. Liquipedia blocks hotlinked <img> embeds (confirmed live —
  // its Special:FilePath URLs render a "hotlinking not allowed" placeholder
  // when embedded on fighters-edge.com), so mirror it to Cloudinary rather
  // than storing the raw Liquipedia URL. Skip the mirror entirely once it's
  // already been done — re-downloading+re-uploading on every discovery pass
  // would be pure waste.
  if (normalized.Image && !(existing && isAlreadyMirrored(existing.Image))) {
    try {
      const mirroredUrl = await mirrorImageToCloudinary(normalized.Image, {
        publicId: normalized.LiquipediaPageTitle,
      });
      if (mirroredUrl) setFields.Image = mirroredUrl;
    } catch (err) {
      console.warn(
        `[discover] failed to mirror image for "${normalized.LiquipediaPageTitle}" to Cloudinary ` +
        `— leaving Image unset this pass:`, err.message
      );
    }
  }
  if (gameMatch) {
    setFields.GameId = gameMatch.id;
    setFields.Games = [gameMatch.id];
  }

  if (existing) {
    await Tournaments.updateOne({ _id: existing._id }, { $set: setFields });
    return existing._id;
  }

  const doc = new Tournaments({
    ...setFields,
    LiquipediaPageTitle: normalized.LiquipediaPageTitle,
    Games: gameMatch ? [gameMatch.id] : [],
    SyncStatus: 'discovered',
  });
  await doc.save();
  return doc._id;
}

// Runs discovery for every configured game, sequentially (the rate limiter
// already serializes individual HTTP calls — running games sequentially too
// just keeps logs/progress readable).
async function discoverAll(gameConfigs, opts) {
  const results = [];
  for (const gameConfig of gameConfigs) {
    console.log(`[discover] ${gameConfig.displayName}: walking Category:${gameConfig.liquipediaTitle} Competitions ...`);
    const result = await discoverGame(gameConfig, opts);
    console.log(
      `[discover] ${gameConfig.displayName}: found ${result.found}, upserted ${result.upserted}` +
      (result.errors.length ? `, ${result.errors.length} error(s)` : '')
    );
    results.push(result);
  }
  return results;
}

module.exports = { discoverGame, discoverAll };
