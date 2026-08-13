// New collection — denormalized final standings per tournament, cheap to query
// for "who placed top 8 at X" without walking the full bracket.
var mongoose = require("mongoose");
var Schema = mongoose.Schema;
const ObjectId = Schema.Types.ObjectId;

var TournamentStandingSchema = new Schema({
  TournamentId: { type: ObjectId, ref: 'Tournaments', required: true, index: true },
  EntrantId: { type: ObjectId, ref: 'tournament-entrants', required: true },
  PlayerId: { type: ObjectId, ref: 'Players', default: null, index: true },

  Placement: { type: Number, required: true, index: true },

  // Provenance. 'prize-pool' and 'startgg' are recorded facts; 'derived' means
  // the placement was inferred from bracket results because Liquipedia left the
  // prize-pool slot nameless (see src/liquipedia/derive-placements.js).
  Source: { type: String, enum: ['startgg', 'prize-pool', 'derived'], default: 'startgg', index: true },
  PlacementConfidence: { type: String, enum: ['high', 'medium'], default: undefined },
  Seed: { type: Number },
  PrizeAmount: { type: Number },
}, {
  timestamps: true,
});

TournamentStandingSchema.index({ TournamentId: 1, EntrantId: 1 }, { unique: true });

module.exports = mongoose.model("tournament-standings", TournamentStandingSchema);
