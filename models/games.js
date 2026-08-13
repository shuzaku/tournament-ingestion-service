// Mirrors Node-Fighters-Edge/models/games.js, extended with a start.gg videogame ID
// so we can filter start.gg tournament/event queries per game without re-resolving
// the ID on every run. Points at the same `Games` Mongo collection.
var mongoose = require("mongoose");
var Schema = mongoose.Schema;

var GameSchema = new Schema({
  Title: {
    type: String,
    required: '{PATH} is required!'
  },
  LogoUrl: {
    type: String
  },
  CoverArt: {
    type: String
  },
  Abbreviation: {
    type: String
  },
  ReleaseDate: {
    type: Date
  },
  IsFeatured: {
    type: Boolean,
  },
  // --- fields added for tournament ingestion ---
  StartggVideogameId: {
    type: Number,
    index: true,
    sparse: true
  },
  LiquipediaCategory: {
    type: String // e.g. "Street Fighter 6" -> Category:Street Fighter 6 Competitions
  }
}, {
  timestamps: true,
});

GameSchema.index({ IsFeatured: 1, ReleaseDate: 1 });

var Games = mongoose.model("Games", GameSchema);

module.exports = Games;
