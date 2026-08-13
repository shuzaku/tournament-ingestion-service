// New collection — raw start.gg bracket sets (individual games/matches within a
// bracket) for a synced tournament.
var mongoose = require("mongoose");
var Schema = mongoose.Schema;
const ObjectId = Schema.Types.ObjectId;

var TournamentSetSchema = new Schema({
  TournamentId: { type: ObjectId, ref: 'Tournaments', required: true, index: true },

  // Where this row came from. start.gg rows are keyed by StartggSetId as
  // before; Liquipedia-sourced rows have no start.gg id at all and are keyed
  // by SourceKey instead (page + bracket slot + ordinal), which is why
  // StartggSetId is no longer required.
  Source: { type: String, enum: ['startgg', 'liquipedia'], default: 'startgg', index: true },
  SourceKey: { type: String },

  StartggSetId: { type: Number, index: true },
  PhaseName: { type: String },
  RoundText: { type: String },

  Entrant1Id: { type: ObjectId, ref: 'tournament-entrants' },
  Entrant2Id: { type: ObjectId, ref: 'tournament-entrants' },
  Entrant1Score: { type: Number },
  Entrant2Score: { type: Number },
  WinnerEntrantId: { type: ObjectId, ref: 'tournament-entrants' },

  CompletedAt: { type: Date },
}, {
  timestamps: true,
});

// Both uniqueness rules are PARTIAL. A plain compound unique index treats a
// missing field as null, so once StartggSetId became optional every
// Liquipedia row for a tournament would have collided on (TournamentId, null).
// Partial filters scope each rule to the rows it actually applies to, and
// mean the ~628k existing start.gg rows need no backfill.
// Names are explicit so they don't clash with the pre-migration
// `TournamentId_1_StartggSetId_1` index that scripts/migrate-source-keys.js drops.
TournamentSetSchema.index(
  { TournamentId: 1, StartggSetId: 1 },
  { unique: true, partialFilterExpression: { StartggSetId: { $exists: true } }, name: 'tsets_tid_startgg_uniq' }
);
TournamentSetSchema.index(
  { TournamentId: 1, Source: 1, SourceKey: 1 },
  { unique: true, partialFilterExpression: { SourceKey: { $exists: true } }, name: 'tsets_tid_source_key_uniq' }
);

module.exports = mongoose.model("tournament-sets", TournamentSetSchema);
