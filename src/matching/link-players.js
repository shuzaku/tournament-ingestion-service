// Links a start.gg entrant's raw gamer tag to an existing Players document.
// Confirmed policy (per user, Aug 2026): flag-and-continue — a low-confidence
// or missing match never blocks a sync, it just leaves PlayerId: null with
// MatchMethod: 'unmatched' and gets written to a manual-review log, mirroring
// the player_merge_plan_*.json pattern already used in
// MicroServices/delete-unused-player-service/logs/. This module deliberately
// never creates a new Players document — that stays a manual/curated step so
// one-off tags from small local tournaments don't pollute the Players collection.
const fs = require('fs');
const path = require('path');
const stringSimilarity = require('string-similarity');
const Players = require('../../models/players');

const FUZZY_THRESHOLD = 0.82; // conservative — false positives (wrong player linked) are worse than false negatives here

let playerCache = null; // { Name, Slug, _id }[] — loaded once per process run
const reviewQueue = [];

async function loadPlayerCache() {
  if (playerCache) return playerCache;
  playerCache = await Players.find({}, 'Name Slug').lean();
  return playerCache;
}

function normalize(name) {
  return (name || '').trim().toLowerCase();
}

async function linkEntrantToPlayer(rawName) {
  const players = await loadPlayerCache();
  const target = normalize(rawName);

  const exactName = players.find((p) => normalize(p.Name) === target);
  if (exactName) {
    return { playerId: exactName._id, confidence: 1, method: 'exact-name' };
  }

  const exactSlug = players.find((p) => p.Slug && normalize(p.Slug) === target);
  if (exactSlug) {
    return { playerId: exactSlug._id, confidence: 1, method: 'exact-slug' };
  }

  let best = null;
  players.forEach((p) => {
    const score = stringSimilarity.compareTwoStrings(target, normalize(p.Name));
    if (!best || score > best.score) best = { player: p, score };
  });

  if (best && best.score >= FUZZY_THRESHOLD) {
    return { playerId: best.player._id, confidence: best.score, method: 'fuzzy' };
  }

  reviewQueue.push({
    rawName,
    bestCandidate: best ? best.player.Name : null,
    bestScore: best ? best.score : 0,
  });

  return { playerId: null, confidence: best ? best.score : 0, method: 'unmatched' };
}

// Flushes the accumulated review queue to logs/, same convention as
// delete-unused-player-service's player_merge_plan_*.json.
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

module.exports = { linkEntrantToPlayer, writeReviewLog, resetReviewQueue };
