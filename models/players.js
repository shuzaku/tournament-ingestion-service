// Unmodified copy of Node-Fighters-Edge/models/players.js. Points at the same
// `Players` collection — this service reads from it (exact-match) and writes
// PlayerId references onto tournament-entrants, but never creates new Players
// documents itself (see src/matching/link-players.js).
var mongoose = require("mongoose");
var Schema = mongoose.Schema;

var PlayerSchema = new Schema({
  Name: {
    type: String,
    required: '{PATH} is required!'
  },
  ImageUrl: {
    type: String
  },
  Slug: {
    type: String
  },
  MatchupAppearance: {
    type: Number,
    default: 0,
    index: true,
  },
  GamesPlayed: [{
    Game: { type: Schema.Types.ObjectId, ref: 'Games' },
    Characters: [{ type: Schema.Types.ObjectId, ref: 'Characters' }]
  }],
  AccountId: {
    type: Schema.Types.ObjectId,
    ref: 'Accounts',
    default: null
  }
}, {
  timestamps: true,
});

var Players = mongoose.model("Players", PlayerSchema);

module.exports = Players;
