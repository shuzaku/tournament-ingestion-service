// Extends Node-Fighters-Edge/models/tournaments.js with source-tracking fields
// needed for idempotent re-syncing against Liquipedia + start.gg. Points at the
// same `Tournaments` collection as the main app — additive fields only, so the
// main app and its existing manually-entered tournaments are unaffected.
var mongoose = require("mongoose");
var Schema = mongoose.Schema;
const ObjectId = Schema.Types.ObjectId;

var TournamentsSchema = new Schema({
  Name: {
    type: String,
    required: '{PATH} is required!'
  },
  Games: [{
    type: ObjectId,
    ref: 'Games'
  }],
  // Single resolved game for auto-ingested (single-game) tournaments — distinct
  // from the curated `Games` array, which can hold multiple games for
  // manually-entered multi-game majors/series. Set alongside SourceGame.
  GameId: { type: ObjectId, ref: 'Games', index: true, sparse: true },
  LogoUrl: {
    type: String
  },
  EventDate: {
    type: Date
  },
  Location: {
    type: String
  },
  Series: {
    type: ObjectId
  },
  Image: {
    type: String
  },
  Tier: {
    type: Number
  },
  IsFinished: {
    type: Boolean,
    default: false
  },
  BracketUrl: {
    type: String
  },
  BracketFilters: [{
    type: String
  }],

  // --- fields added for tournament ingestion ---

  // Liquipedia source
  LiquipediaUrl: { type: String, index: true },
  LiquipediaPageTitle: { type: String }, // exact page title, e.g. "Evolution Championship Series/2026/IVS"
  LiquipediaStartggRef: { type: String }, // raw `startgg=` infobox value, if present, e.g. "tournament/evo-2026/event/invincible-vs"
  SourceGame: { type: String }, // raw game label as discovered, for debugging mismatches

  // start.gg source
  StartggId: { type: Number, index: true, sparse: true },
  StartggEventId: { type: Number, index: true, sparse: true },
  StartggSlug: { type: String },

  // Sync bookkeeping
  EndDate: { type: Date },
  PrizePool: { type: Number },
  EntrantCount: { type: Number },
  LastSyncedAt: { type: Date },
  SyncStatus: {
    type: String,
    // 'liquipedia-synced' = entrants/sets/standings were recovered by parsing
    // Liquipedia bracket wikitext, not from a matched start.gg event. Kept
    // distinct from 'synced' so provenance stays legible and so these don't
    // get picked up by the start.gg retry sweep.
    enum: ['discovered', 'matched', 'unmatched', 'synced', 'liquipedia-synced', 'error'],
    default: 'discovered',
    index: true
  },
  SyncError: { type: String },
  // How many times Phase 3 has failed on this tournament in a row — lets
  // app.js retry an 'error' tournament automatically (transient failures like
  // rate limits/timeouts shouldn't permanently strand it) while still giving
  // up after SYNC_MAX_RETRIES attempts rather than retrying a tournament
  // that's broken for good (e.g. its start.gg event was deleted). Reset to 0
  // on a successful sync.
  SyncErrorCount: { type: Number, default: 0 },
}, {
  timestamps: true,
});

var Tournaments = mongoose.model("Tournaments", TournamentsSchema);

module.exports = Tournaments;
