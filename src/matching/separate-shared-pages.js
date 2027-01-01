// Takes strangers with the same name off each other's player pages. See
// find-shared-pages.js for who counts as a stranger. Runs in every import, and
// by hand with scripts/separate-shared-pages.js.
const fs = require('fs');
const path = require('path');
const { mongoose } = require('../db/connection');
const TournamentEntrant = require('../../models/tournament-entrants');
const TournamentSet = require('../../models/tournament-sets');
const TournamentStanding = require('../../models/tournament-standings');
const Tournaments = require('../../models/tournaments');
const { loadPlayers } = require('./link-players');
const { findSharedPages } = require('./find-shared-pages');

async function planSeparations() {
  const videos = await mongoose.connection.db.collection('tournament-matches')
    .find({ TournamentId: { $ne: null } }, { projection: { TournamentId: 1, Team1Players: 1, Team2Players: 1 } })
    .toArray();
  const filmed = [...new Set(videos.map((v) => String(v.TournamentId)))];
  const [{ players, index }, entrants, tournaments, sets] = await Promise.all([
    loadPlayers(),
    TournamentEntrant.find({ StartggPlayerId: { $ne: null } }, 'TournamentId RawName StartggPlayerId PlayerId NotPlayerId MatchMethod MatchConfidence').lean(),
    Tournaments.find({}, 'Name SourceGame EventDate').lean(),
    TournamentSet.find({ TournamentId: { $in: filmed } }, 'TournamentId Entrant1Id Entrant2Id').lean(),
  ]);
  const names = new Map(players.map((p) => [String(p._id), p.Name]));
  const plan = findSharedPages(index, players, entrants, tournaments, sets, videos);
  plan.elsewhere.forEach((r) => { r.targetName = names.get(String(r.target)); });
  return { ...plan, tournaments };
}

// One row per entrant: what it was, and what it becomes.
function changes({ strangers, elsewhere }) {
  return [...strangers, ...elsewhere].flatMap((r) => r.account.entrants.map((e) => ({
    entrantId: e._id,
    rawName: e.RawName,
    playerName: r.player.Name,
    before: { PlayerId: e.PlayerId, MatchMethod: e.MatchMethod, MatchConfidence: e.MatchConfidence, NotPlayerId: e.NotPlayerId || null },
    after: r.target
      ? { PlayerId: r.target, MatchMethod: 'account', MatchConfidence: 1, NotPlayerId: e.NotPlayerId || null }
      // NotPlayerId is what keeps the import from linking them here again.
      : { PlayerId: null, MatchMethod: 'unmatched', MatchConfidence: e.MatchConfidence, NotPlayerId: e.PlayerId },
  })));
}

// Skips any entrant that someone has changed since.
async function save(rows, from, to) {
  if (!rows.length) return 0;
  const result = await TournamentEntrant.bulkWrite(rows.map((r) => ({
    updateOne: { filter: { _id: r.entrantId, PlayerId: r[from].PlayerId }, update: { $set: r[to] } },
  })));
  await TournamentStanding.bulkWrite(rows.map((r) => ({
    updateMany: { filter: { EntrantId: r.entrantId, PlayerId: r[from].PlayerId }, update: { $set: { PlayerId: r[to].PlayerId } } },
  })));
  return result.modifiedCount;
}

// Saves a list for undoSeparations() in logs/ first.
async function applySeparations(plan) {
  const rows = changes(plan);
  if (!rows.length) return { count: 0, file: null };
  const file = path.join(__dirname, '..', '..', 'logs', `separated-entrants-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(rows, null, 2));
  return { count: await save(rows, 'before', 'after'), file };
}

function undoSeparations(file) {
  return save(JSON.parse(fs.readFileSync(file, 'utf8')), 'after', 'before');
}

module.exports = { planSeparations, applySeparations, undoSeparations, save };
