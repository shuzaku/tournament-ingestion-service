// Phase 1 — Liquipedia discovery.
//
// For each configured game: walk Category:<Game> Competitions for the list of
// tournament page titles, fetch each page's wikitext, parse its Infobox league,
// and upsert into the Tournaments collection with SyncStatus: 'discovered'
// (or leave alone if it's already further along, e.g. 'matched'/'synced' from
// a previous run — discovery should never regress sync progress).
const { getAllCategoryMembers, eachPageWikitext, getPageMoves } = require('./client');
const { normalizeTournamentPage } = require('./normalize');
const { findExisting } = require('./existing-tournament');
const { gameFromTitle } = require('./page-game');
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

// Loads what is needed to tell whether a page that is new to the import is a
// tournament that is already saved. Returns null when every page is known.
async function loadSavedTournaments(candidates, gameConfig, gameMatch) {
  const fields = 'Name EventDate LiquipediaPageTitle LiquipediaStartggRef SyncStatus Image';
  const known = new Set(await Tournaments.distinct('LiquipediaPageTitle', { LiquipediaPageTitle: { $in: candidates } }));
  if (candidates.every((title) => known.has(title))) return null;

  const saved = await Tournaments.find(
    { SourceGame: gameConfig.displayName, LiquipediaPageTitle: { $nin: [null, ''] } }, fields
  ).lean();
  // A tournament with several games is a parent of the per-game pages, not a
  // copy of one, so only those with exactly this game count.
  const unlinked = gameMatch ? await Tournaments.find({
    LiquipediaPageTitle: { $in: [null, ''] },
    $or: [
      { Games: { $size: 1, $all: [gameMatch.id] } },
      { GameId: gameMatch.id, 'Games.1': { $exists: false } },
    ],
  }, fields).lean() : [];

  const listed = new Set(candidates);
  const unlisted = saved.map((doc) => doc.LiquipediaPageTitle).filter((title) => !listed.has(title));
  const { moved, missing } = await getPageMoves(unlisted);
  return { saved, unlinked, moved, missing, listed };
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

  let savedTournaments;
  try {
    savedTournaments = await loadSavedTournaments(candidates, gameConfig, gameMatch);
  } catch (err) {
    // Without this, renamed pages would be added as second copies. New pages
    // wait for the next run; known ones are still updated below.
    console.error(`[discover] could not check "${gameConfig.displayName}" for renamed pages, adding no new tournaments this run:`, err.message);
    errors.push(`renamed page check: ${err.message}`);
    savedTournaments = { failed: true };
  }

  // Pages listed under this game by mistake are saved under their own.
  const otherGames = new Map(); // game key -> { config, match }
  async function resolveOtherGame(config) {
    if (!otherGames.has(config.key)) {
      otherGames.set(config.key, { config, match: await resolveGameDoc(config.displayName) });
    }
    return otherGames.get(config.key);
  }

  for await (const [pageTitle, wikitext, readError] of eachPageWikitext(candidates)) {
    try {
      if (readError) throw readError;
      if (!wikitext) {
        errors.push(`${pageTitle}: no wikitext returned`);
        continue;
      }

      const titleGame = gameFromTitle(pageTitle);
      let game = { config: gameConfig, match: gameMatch };
      let saved = savedTournaments;
      if (titleGame && titleGame.key !== gameConfig.key) {
        console.warn(`[discover] "${pageTitle}" is listed under ${gameConfig.displayName}, saving it as ${titleGame.displayName}`);
        game = await resolveOtherGame(titleGame);
        saved = await loadSavedTournaments([pageTitle], game.config, game.match);
      }

      const normalized = normalizeTournamentPage(pageTitle, wikitext, game.config);
      if (!normalized) {
        errors.push(`${pageTitle}: no Infobox league found (likely not a tournament overview page)`);
        continue;
      }

      const id = await upsertDiscoveredTournament(normalized, game.match, saved);
      if (!id) continue;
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
//
// A page that is new to the import may still be a saved tournament: see
// existing-tournament.js. Returns null when nothing was saved.
async function upsertDiscoveredTournament(normalized, gameMatch, savedTournaments) {
  let existing = await Tournaments.findOne({ LiquipediaPageTitle: normalized.LiquipediaPageTitle });
  let link = null;
  if (!existing && savedTournaments) {
    if (savedTournaments.failed) return null;
    link = findExisting(normalized, savedTournaments);
    if (link) {
      const oldTitle = link.doc.LiquipediaPageTitle;
      console.log(`[discover] "${normalized.LiquipediaPageTitle}" is the saved tournament "${link.doc.Name}" ` +
        `(${link.reason}${oldTitle ? `, was "${oldTitle}"` : ''})`);
      // Two pages for one event that are both still listed: keep the one in use.
      if (oldTitle && savedTournaments.listed.has(oldTitle)) return null;
      existing = link.doc;
    }
  }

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

  if (link) {
    setFields.LiquipediaPageTitle = normalized.LiquipediaPageTitle;
    // One made on the site has no status, and needs one to be matched to start.gg.
    if (!existing.SyncStatus) setFields.SyncStatus = 'discovered';
    // Each saved tournament can be only one page.
    savedTournaments.saved = savedTournaments.saved.filter((doc) => doc !== existing);
    savedTournaments.unlinked = savedTournaments.unlinked.filter((doc) => doc !== existing);
    savedTournaments.saved.push({ ...existing, ...setFields });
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
  if (savedTournaments) savedTournaments.saved.push(doc.toObject());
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
