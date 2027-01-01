// Links entrants whose player page was made after their bracket was imported.
// See find-relinks.js for who qualifies. Runs at the end of every import, and by
// hand with scripts/relink-from-videos.js.
const fs = require('fs');
const path = require('path');
const { mongoose } = require('../db/connection');
const TournamentEntrant = require('../../models/tournament-entrants');
const TournamentSet = require('../../models/tournament-sets');
const TournamentStanding = require('../../models/tournament-standings');
const { loadPlayers } = require('./link-players');
const { findRelinks } = require('./find-relinks');

async function planRelinks() {
  const videos = await mongoose.connection.db.collection('tournament-matches')
    .find({ TournamentId: { $ne: null } }, { projection: { TournamentId: 1, Team1Players: 1, Team2Players: 1 } })
    .toArray();
  const inVideos = { TournamentId: { $in: [...new Set(videos.map((v) => String(v.TournamentId)))] } };
  const [{ players, index }, entrants, sets, playerAccounts] = await Promise.all([
    loadPlayers(),
    TournamentEntrant.find(inVideos, 'TournamentId RawName StartggPlayerId PlayerId').lean(),
    TournamentSet.find(inVideos, 'TournamentId Entrant1Id Entrant2Id').lean(),
    TournamentEntrant.aggregate([
      { $match: { PlayerId: { $ne: null }, StartggPlayerId: { $ne: null } } },
      { $group: { _id: { playerId: '$PlayerId', startggPlayerId: '$StartggPlayerId' } } },
      { $replaceRoot: { newRoot: '$_id' } },
    ]),
  ]);
  const names = new Map(players.map((p) => [String(p._id), p.Name]));
  const named = (rows) => rows.map((r) => ({ ...r, playerName: names.get(String(r.playerId)) }));
  const { links, held } = findRelinks(index, entrants, sets, videos, playerAccounts);
  return { links: named(links), held: named(held) };
}

// Saves the links, and first a list of them in logs/ for undoRelinks().
async function applyRelinks(links) {
  if (!links.length) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(__dirname, '..', '..', 'logs', `relinked-entrants-${stamp}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(links.map((l) => ({
    entrantId: l.entrant._id, rawName: l.entrant.RawName, playerId: l.playerId, playerName: l.playerName,
  })), null, 2));

  // Only rows that are still unlinked, in case someone linked one meanwhile.
  await TournamentEntrant.bulkWrite(links.map((l) => ({
    updateOne: {
      filter: { _id: l.entrant._id, PlayerId: null },
      update: { $set: { PlayerId: l.playerId, MatchMethod: l.method, MatchConfidence: l.confidence } },
    },
  })));
  await TournamentStanding.bulkWrite(links.map((l) => ({
    updateMany: { filter: { EntrantId: l.entrant._id, PlayerId: null }, update: { $set: { PlayerId: l.playerId } } },
  })));
  return file;
}

async function undoRelinks(file) {
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  const entrants = await TournamentEntrant.bulkWrite(rows.map((r) => ({
    updateOne: {
      filter: { _id: r.entrantId, PlayerId: r.playerId },
      update: { $set: { PlayerId: null, MatchMethod: 'unmatched' }, $unset: { MatchConfidence: 1 } },
    },
  })));
  await TournamentStanding.bulkWrite(rows.map((r) => ({
    updateMany: { filter: { EntrantId: r.entrantId, PlayerId: r.playerId }, update: { $set: { PlayerId: null } } },
  })));
  return entrants.modifiedCount;
}

module.exports = { planRelinks, applyRelinks, undoRelinks };
