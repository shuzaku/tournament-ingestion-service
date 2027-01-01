// Links a start.gg entrant's raw gamer tag to an existing Players document.
// Confirmed policy (per user, Aug 2026): flag-and-continue — a low-confidence
// or missing match never blocks a sync, it just leaves PlayerId: null with
// MatchMethod: 'unmatched' and gets written to a manual-review log, mirroring
// the unused-players-*.json reports written to
// MicroServices/player-cleanup-service/logs/. This module deliberately
// never creates a new Players document — that stays a manual/curated step so
// one-off tags from small local tournaments don't pollute the Players collection.
const fs = require('fs');
const path = require('path');
const stringSimilarity = require('string-similarity');
const Players = require('../../models/players');
const TournamentEntrant = require('../../models/tournament-entrants');
const { buildIndex, choosePlayer } = require('./choose-player');

let cachePromise = null; // players and account links, loaded once per process run
const reviewQueue = [];

// Players and account links as they are in the database right now.
function loadPlayers() {
  return Promise.all([
    Players.find({}, 'Name Slug').lean(),
    TournamentEntrant.aggregate([
      {
        $match: {
          StartggPlayerId: { $ne: null },
          PlayerId: { $ne: null },
          MatchMethod: { $in: ['manual', 'exact-name', 'exact-slug'] },
        },
      },
      { $group: { _id: { a: '$StartggPlayerId', p: '$PlayerId', m: '$MatchMethod' }, count: { $sum: 1 } } },
    ]),
    TournamentEntrant.aggregate([
      { $match: { NotPlayerId: { $ne: null }, StartggPlayerId: { $ne: null } } },
      { $group: { _id: { a: '$StartggPlayerId', p: '$NotPlayerId' } } },
    ]),
  ]).then(([players, links, separated]) => ({
    players,
    index: buildIndex(players, links.map((l) => ({
      startggPlayerId: l._id.a, playerId: l._id.p, matchMethod: l._id.m, count: l.count,
    })), separated.map((s) => ({ startggPlayerId: s._id.a, playerId: s._id.p }))),
  }));
}

function loadCache() {
  if (!cachePromise) {
    cachePromise = loadPlayers();
    cachePromise.catch(() => { cachePromise = null; });
  }
  return cachePromise;
}

// startggPlayerId: the entrant's start.gg account, when the source has one.
async function linkEntrantToPlayer(rawName, startggPlayerId = null) {
  const { players, index } = await loadCache();
  const link = choosePlayer(index, rawName, startggPlayerId);
  if (link) return link;

  // The closest name is only a hint for the review log, never a link.
  const target = (rawName || '').trim().toLowerCase();
  let best = null;
  players.forEach((p) => {
    const score = stringSimilarity.compareTwoStrings(target, (p.Name || '').trim().toLowerCase());
    if (!best || score > best.score) best = { player: p, score };
  });

  reviewQueue.push({
    rawName,
    bestCandidate: best ? best.player.Name : null,
    bestScore: best ? best.score : 0,
  });

  return { playerId: null, confidence: best ? best.score : 0, method: 'unmatched' };
}

// Flushes the accumulated review queue to logs/, same convention as
// player-cleanup-service's unused-players-*.json.
function writeReviewLog() {
  if (reviewQueue.length === 0) return null;

  const logsDir = path.join(__dirname, '..', '..', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(logsDir, `player_link_review_${stamp}.json`);
  fs.writeFileSync(filePath, JSON.stringify(reviewQueue, null, 2), 'utf8');

  console.log(`[link-players] wrote ${reviewQueue.length} unmatched entrant(s) to ${filePath}`);
  return filePath;
}

function resetReviewQueue() {
  reviewQueue.length = 0;
}

module.exports = { loadPlayers, linkEntrantToPlayer, writeReviewLog, resetReviewQueue };
