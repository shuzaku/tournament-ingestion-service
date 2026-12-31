// Moves video clips off multi-game "parent" tournament records onto the
// per-game records, matching on GameId.
//
// Background: tournaments used to be one record per real-world event holding
// several games (Combo Breaker 2025 lists 13). Since the start.gg/Liquipedia
// ingestion went in, a tournament record represents ONE game — so the same
// event now also has a per-game record for each game covered, each carrying its
// own entrants/sets/standings. The video clips stayed behind on the old parent.
//
// This repoints tournament-matches.TournamentId to the per-game record whose
// GameId matches the clip's own GameId.
//
// Clips whose game has NO per-game record (Liquipedia's fighters wiki doesn't
// cover Rivals of Aether 2 or Smash Ultimate, for example) are deliberately
// LEFT on the parent — measured at 130 of 1,349. The parent record therefore
// survives as the home for untracked games rather than being deleted.
//
// Only tournament-matches rows are touched. Nothing is deleted.
//
// Usage:
//   node scripts/redistribute-clips-to-game-records.js             # dry run
//   node scripts/redistribute-clips-to-game-records.js --commit
//   node scripts/redistribute-clips-to-game-records.js --parent <id> --commit
require('dotenv').config();

const db = require('../src/db/connection');
const { mongoose } = require('../src/db/connection');

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const DAY = 864e5;

// A canonical per-game record's page ends in the game's short code. Side
// formats use a descriptive suffix instead ("/Teams Cup").
const CANONICAL_GAME_PAGE = /\/(SF6|SF5|T8|T7|GGST|GGXRD|DBFZ|MK1|MK11|CotW|UNI2|UNICLR|GBVSR|GBVS|SBU|KOF15|KOF14|2XKO|MVC|MBTL|BBCF|IVS|AWT|TFH|SamSho|Tokon|MT)$/i;

async function loadCandidates(conn, onlyParentId) {
  const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);

  const rows = await conn.collection('tournaments').aggregate([
    { $match: { EventDate: { $ne: null, $lt: today } } },
    { $lookup: { from: 'tournament-standings', localField: '_id', foreignField: 'TournamentId', as: 'st' } },
    { $lookup: { from: 'tournament-sets', localField: '_id', foreignField: 'TournamentId', as: 'se' } },
    { $lookup: { from: 'tournament-entrants', localField: '_id', foreignField: 'TournamentId', as: 'en' } },
    { $lookup: { from: 'tournament-matches', localField: '_id', foreignField: 'TournamentId', as: 'vids' } },
    { $project: { Name: 1, EventDate: 1, Games: 1, GameId: 1, LiquipediaPageTitle: 1,
      nSt: { $size: '$st' }, nSe: { $size: '$se' }, nEn: { $size: '$en' }, nVid: { $size: '$vids' } } },
  ], { allowDiskUse: true }).toArray();

  const empty = rows.filter((r) => r.nSt === 0 && r.nSe === 0 && r.nEn === 0);
  const full = rows.filter((r) => !(r.nSt === 0 && r.nSe === 0 && r.nEn === 0));

  const byName = new Map();
  full.forEach((f) => { const k = norm(f.Name); if (!byName.has(k)) byName.set(k, []); byName.get(k).push(f); });

  // Parents = curated records with clips, that have same-named per-game twins
  // but are NOT a safe 1:1 merge (handled by merge-duplicate-tournaments.js).
  const parents = [];
  empty.forEach((e) => {
    if (onlyParentId && String(e._id) !== String(onlyParentId)) return;
    if (e.nVid === 0) return;
    const cands = byName.get(norm(e.Name));
    if (!cands) return;
    const twin = cands.find((f) => Math.abs(new Date(f.EventDate) - new Date(e.EventDate)) <= 7 * DAY);
    if (!twin) return;
    const g = e.Games || [];
    const safeMerge = g.length === 1 && twin.GameId && String(g[0]) === String(twin.GameId);
    if (safeMerge) return;
    parents.push(e);
  });

  return { parents, full };
}

async function main() {
  const commit = process.argv.includes('--commit');
  const pIdx = process.argv.indexOf('--parent');
  const onlyParentId = pIdx !== -1 ? process.argv[pIdx + 1] : null;

  console.log(`=== redistribute clips to per-game records (${commit ? 'COMMIT' : 'DRY RUN'}) ===\n`);
  await db.connect();
  const conn = mongoose.connection.db;

  const { parents, full } = await loadCandidates(conn, onlyParentId);
  const games = await conn.collection('games').find({}, { projection: { Title: 1 } }).toArray();
  const gameName = new Map(games.map((g) => [String(g._id), g.Title]));

  let moved = 0;
  let left = 0;

  for (const parent of parents) {
    const siblings = full.filter(
      (f) => norm(f.Name) === norm(parent.Name) &&
             Math.abs(new Date(f.EventDate) - new Date(parent.EventDate)) <= 7 * DAY &&
             f.GameId
    );
    // Group siblings by game. Several events run more than one bracket for the
    // same game — Ultimate Fighting Arena 2025 has both
    // ".../2025/SF6" (singles) and ".../2025/Teams Cup" (also Street Fighter 6),
    // sharing an identical Name. GameId alone can't separate them, so prefer
    // the record whose page ends in the canonical game code and treat anything
    // still ambiguous as unresolvable rather than guessing.
    const byGameAll = new Map();
    siblings.forEach((s) => {
      const k = String(s.GameId);
      if (!byGameAll.has(k)) byGameAll.set(k, []);
      byGameAll.get(k).push(s);
    });

    const byGame = new Map();
    const tiebreaks = [];
    byGameAll.forEach((list, k) => {
      if (list.length === 1) { byGame.set(k, list[0]); return; }
      const canonical = list.filter((s) => CANONICAL_GAME_PAGE.test(String(s.LiquipediaPageTitle || '')));
      if (canonical.length === 1) {
        byGame.set(k, canonical[0]);
        tiebreaks.push(`${gameName.get(k) || k}: chose ${canonical[0].LiquipediaPageTitle} over ${list.filter((s) => s !== canonical[0]).map((s) => s.LiquipediaPageTitle).join(', ')}`);
      } else {
        byGame.set(k, null);
      }
    });

    const clips = await conn.collection('tournament-matches')
      .find({ TournamentId: parent._id }, { projection: { GameId: 1 } }).toArray();

    console.log(`"${String(parent.Name).slice(0, 40)}"  ${clips.length} clips, ${siblings.length} per-game records`);
    tiebreaks.forEach((t) => console.log(`     tiebreak: ${t}`));

    const perGame = {};
    clips.forEach((c) => {
      const k = String(c.GameId || 'none');
      (perGame[k] = perGame[k] || []).push(c._id);
    });

    for (const [gameId, clipIds] of Object.entries(perGame)) {
      const target = byGame.get(gameId);
      const label = gameName.get(gameId) || gameId;

      if (!target) {
        left += clipIds.length;
        console.log(`     stays on parent: ${String(label).slice(0, 34).padEnd(34)} ${clipIds.length} clip(s) — no per-game record`);
        continue;
      }

      console.log(`     -> ${String(label).slice(0, 30).padEnd(30)} ${String(clipIds.length).padStart(3)} clip(s) -> ${target._id} (${target.LiquipediaPageTitle || 'no page'})`);
      if (commit) {
        const res = await conn.collection('tournament-matches')
          .updateMany({ _id: { $in: clipIds } }, { $set: { TournamentId: target._id } });
        const n = res.modifiedCount != null ? res.modifiedCount : res.result && res.result.nModified;
        if (n !== clipIds.length) console.log(`        WARNING: expected ${clipIds.length} updates, driver reported ${n}`);
      }
      moved += clipIds.length;
    }
  }

  console.log('\n=== TOTALS ===');
  console.log(`parents processed:      ${parents.length}`);
  console.log(`clips ${commit ? 'moved' : 'to move'}:        ${moved}`);
  console.log(`clips left on parents:  ${left} (game has no per-game record)`);
  if (!commit) console.log('\nDry run — nothing changed. Re-run with --commit.');

  await db.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
