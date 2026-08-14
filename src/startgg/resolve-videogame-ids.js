// Phase 0 — resolves and caches start.gg videogame IDs for the 14 configured
// games, so match-tournament.js/fetch-bracket.js never have to guess an ID.
//
// Query shape verified against developer.start.gg/docs/examples/queries/videogame-id-by-name
// (Aug 2026): you cannot filter by displayName, only `name`, and `name` does a
// loose/partial match server-side — so for games where the obvious query
// returns 0 or >1 candidates, this logs the raw candidate list and picks
// nothing automatically rather than guessing wrong.
const { gql } = require('./client');
const Games = require('../../models/games');
const { resolveGameDoc } = require('../matching/resolve-game-doc');

const VIDEOGAME_QUERY = `
  query VideogameQuery($name: String) {
    videogames(query: { filter: { name: $name }, perPage: 10 }) {
      nodes {
        id
        name
        displayName
      }
    }
  }
`;

async function lookupVideogameId(name) {
  const data = await gql(VIDEOGAME_QUERY, { name });
  return (data.videogames && data.videogames.nodes) || [];
}

// Tries a couple of name variants (full display name, then a shortened
// version without subtitle punctuation) since start.gg's own game names don't
// always match Liquipedia's exact title formatting (colons, en-dashes, etc.).
function nameVariants(displayName) {
  const variants = [displayName];
  const stripped = displayName.replace(/[:\-–—].*$/, '').trim();
  if (stripped && stripped !== displayName) variants.push(stripped);
  return variants;
}

async function resolveAll(gameConfigs) {
  const results = [];

  for (const gameConfig of gameConfigs) {
    let matched = null;
    let candidates = [];

    for (const variant of nameVariants(gameConfig.displayName)) {
      candidates = await lookupVideogameId(variant);
      if (candidates.length === 1) {
        matched = candidates[0];
        break;
      }
      if (candidates.length > 1) {
        // Prefer an exact displayName match among multiple candidates.
        const exact = candidates.find((c) => c.displayName === gameConfig.displayName);
        if (exact) {
          matched = exact;
          break;
        }
      }
    }

    if (matched) {
      gameConfig.startggVideogameId = Number(matched.id);
      // Resolve the Games document rather than matching on Title — with
      // { Title: displayName } this updated NOTHING for the 9 of 12 games whose
      // stored title isn't byte-identical to config/games.js ("FATAL FURY: City
      // of the Wolves", "Guilty Gear Strive", "Dragonball FighterZ", ...), so
      // the id was re-resolved from start.gg on every run and never cached.
      const gameDoc = await resolveGameDoc(gameConfig.displayName);
      if (gameDoc) {
        await Games.updateOne(
          { _id: gameDoc.id },
          { $set: { StartggVideogameId: Number(matched.id) } },
          { upsert: false }
        );
      } else {
        console.warn(
          `[startgg] resolved "${gameConfig.displayName}" -> ${matched.id}, but no Games document ` +
          'matches it, so the id could not be cached — it will be re-resolved next run.'
        );
      }
      console.log(`[startgg] resolved "${gameConfig.displayName}" -> videogame id ${matched.id} (${matched.displayName})`);
      results.push({ game: gameConfig.key, videogameId: Number(matched.id), status: 'resolved' });
    } else {
      console.warn(
        `[startgg] could not confidently resolve videogame id for "${gameConfig.displayName}" — ` +
        `${candidates.length} candidate(s): ${candidates.map((c) => `${c.id}:${c.displayName}`).join(', ') || 'none'}. ` +
        `Set src/config/games.js startggVideogameId manually after checking the API Explorer.`
      );
      results.push({ game: gameConfig.key, videogameId: null, status: 'unresolved', candidates });
    }
  }

  return results;
}

module.exports = { resolveAll, lookupVideogameId };
