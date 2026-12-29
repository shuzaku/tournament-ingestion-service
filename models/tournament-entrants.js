// New collection — start.gg entrants for a synced tournament. Distinct from the
// existing `tournament-matches` collection (which holds curated video-clip
// matches for the review/analysis feature) so we don't conflate the two.
var mongoose = require("mongoose");
var Schema = mongoose.Schema;
const ObjectId = Schema.Types.ObjectId;

var TournamentEntrantSchema = new Schema({
  TournamentId: { type: ObjectId, ref: 'Tournaments', required: true, index: true },
  // See tournament-sets.js — Liquipedia-sourced rows carry no start.gg ids and
  // are keyed by SourceKey (the normalized entrant name) instead.
  Source: { type: String, enum: ['startgg', 'liquipedia'], default: 'startgg', index: true },
  SourceKey: { type: String },

  StartggEntrantId: { type: Number, index: true },
  StartggParticipantId: { type: Number }, // per-tournament-registration id — NOT stable across events for the same person, kept for reference only
  StartggPlayerId: { type: Number, index: true }, // start.gg account-level Player.id — stable across every tournament that account registers for (see fetch-bracket.js's ENTRANTS_QUERY comment)
  RawName: { type: String, required: true }, // gamer tag as it appears on start.gg
  Seed: { type: Number },
  FinalPlacement: { type: Number },

  // Player-linking (see src/matching/link-players.js)
  PlayerId: { type: ObjectId, ref: 'Players', default: null, index: true },
  // A player with the same name who this account is known NOT to be, so the
  // import doesn't link them again.
  NotPlayerId: { type: ObjectId, ref: 'Players' },
  MatchConfidence: { type: Number }, // 0-1, similarity score used to link PlayerId
  MatchMethod: {
    type: String,
    enum: ['exact-name', 'exact-slug', 'account', 'fuzzy', 'manual', 'unmatched'],
    default: 'unmatched'
  },
}, {
  timestamps: true,
});

// Partial for the same reason as tournament-sets — see that file's comment.
TournamentEntrantSchema.index(
  { TournamentId: 1, StartggEntrantId: 1 },
  { unique: true, partialFilterExpression: { StartggEntrantId: { $exists: true } }, name: 'tent_tid_startgg_uniq' }
);
TournamentEntrantSchema.index(
  { TournamentId: 1, Source: 1, SourceKey: 1 },
  { unique: true, partialFilterExpression: { SourceKey: { $exists: true } }, name: 'tent_tid_source_key_uniq' }
);

module.exports = mongoose.model("tournament-entrants", TournamentEntrantSchema);
