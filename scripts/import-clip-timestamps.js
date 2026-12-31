// Imports a "match timestamps" text file (TampaNeverSleeps / ParagonFGC video
// chapter lists) into tournament-matches.
//
// File shape:
//   ======  /  CHANNEL – GAME  /  ======
//   ## <video title>
//   2026-12-10 · https://youtu.be/<id>
//   0:25 zx04 (Ken) vs Dybbuk (Akuma)
//   3:01:51 Azan (Jamie) vs Punk (Chun-Li) [Grand Finals]
//
// Each video is attached to an existing per-game tournament record when there
// is one; a numbered weekly with no record gets a new one, named the way
// Liquipedia ingestion names them so merge-duplicate-tournaments.js can pair
// them up if that page is ingested later.
//
// Players: exact name match, then punctuation-insensitive match. Near misses
// are only REPORTED, never auto-linked. Unmatched names are created, as the
// site's own bulk import page does.
//
// Usage:
//   node scripts/import-clip-timestamps.js <file>             # dry run
//   node scripts/import-clip-timestamps.js <file> --commit
//   node scripts/import-clip-timestamps.js --undo <manifest.json> [--commit]
//
// Re-running is safe: a clip whose VideoUrl + ClipStart exists is skipped.
// --commit writes a manifest of every created _id to logs/, for --undo.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const stringSimilarity = require('string-similarity');
const db = require('../src/db/connection');
const { mongoose } = db;

const DAY = 864e5;
const LOGS = path.join(__dirname, '..', 'logs');
const lc = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
const alnum = (s) => lc(s).normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');

// Section heading -> Games.Title, plus the label used in new weekly names.
const GAMES = {
  'STREET FIGHTER 6': { title: 'Street Fighter 6', label: 'Street Fighter 6' },
  'TEKKEN 8': { title: 'Tekken 8', label: 'Tekken 8' },
  'GUILTY GEAR STRIVE': { title: 'Guilty Gear Strive', label: 'GGST' },
  'AVATAR LEGENDS': { title: 'Avatar Legends', label: 'Avatar Legends' },
  'MARVEL TŌKON': { title: 'Marvel Tokon', label: 'Marvel Tokon' },
  '2XKO': { title: '2XKO', label: '2XKO' },
};

// Spellings in the file -> Characters.Name. Keys are alnum()'d.
const ALIASES = {
  'Street Fighter 6': { terrybogard: 'Terry', maishiranui: 'Mai', mbison: 'Bison', yasime: 'Yasmine', jaime: 'Jamie' },
  'Tekken 8': {
    victorchevalier: 'Victor', heihachimishima: 'Heihachi', rogerjr: 'Roger', lingxiaoyu: 'Xiaoyu',
    bryanfury: 'Bryan', jinkazama: 'Jin', leroysmith: 'Leroy', eddygordo: 'Eddy', lidiasobieska: 'Lidia',
    stevefox: 'Steve', asukakazama: 'Asuka', yoshmitsu: 'Yoshimitsu', yoshimitu: 'Yoshimitsu',
    annawilliams: 'Anna', paulphoenix: 'Paul', ninawilliams: 'Nina', kazuyamishima: 'Kazuya', cliverosfield: 'Clive',
  },
  'Guilty Gear Strive': {
    ragnathebloodedge: 'Ragna', milliarage: 'Millia', millarage: 'Millia', solbadguy: 'Sol', sinkiske: 'Sin',
    chippzanuff: 'Chipp', goldlewisdickinson: 'Goldlewis', elpheltvalentine: 'Elphelt', anjimito: 'Anji',
    ramlethalvalentine: 'Ramlethal', asukar: 'ASUKA', axllow: 'Axl', leowhitefang: 'Leo', dizzy: 'Queen Dizzy',
    kykiske: 'Ky', jamkuradoberi: 'Jam', jack0: "Jack-O'",
  },
  'Avatar Legends': { avatarstateaang: 'Avatar Aang' },
  'Marvel Tokon': {
    phoenixcyclops: 'Cyclops', phoenixcylcops: 'Cyclops', peni: 'Peni Parker', doom: 'Doctor Doom',
    drdoom: 'Doctor Doom', spider: 'Spider-Man',
  },
  '2XKO': { jink: 'Jinx', blizcrank: 'Blitzcrank', blitcrank: 'Blitzcrank', teeemo: 'Teemo', switchedtobraum: 'Braum' },
};
// 2XKO fuses are not characters.
const FUSES = new Set(['teamfight', 'doubledown', 'freestyle', '2xassist', 'juggernaut', 'sidekick', 'randomselect']);

// Same player, different spelling. Checked by hand; everything less certain is
// left as its own player and listed under nearMisses in the report.
const PLAYER_ALIASES = {
  'sr nuckledu': 'Nuckledu', 'night purifier': 'niight purifier', romerules: 'romerulez',
  ubreakabledoof: 'UNBREAKABLEDOOF', fabulouszucchini19: 'FABULOUSZUCCHINI', ballsohardmfwfm: 'BALLSOHARD',
  eastsidegoon: 'TheEastSideGoon', blackvegetafgc: 'Black Vegeta', yohosie: 'riot yohosie',
  'piñacolada': 'PINACOLADA', bigdame21: 'bigdame', jordonyadig: 'JordanYaDig', classifed: 'Classified',
  'pip gameing': 'pip gaming', memphis_legendsttv: 'Memphis_Legends', ttvcavemanat370: 'CAVEMANAT370',
  'ttv prince legit': 'PRINCE LEGIT', chanklatomica22: 'Chanklatomica', thejimmy246: 'Jimmy246',
  docmorales24: 'Docmorales',
};

// Not one-on-one brackets, or no game record on the site.
const SKIP_VIDEOS = [
  [/Side Swap|Crew Battle|Draft Day/i, 'team-vs-team event (no individual players per set)'],
  [/T5DR/i, 'Tekken 5 DR is not a game on the site'],
];

// Videos of events that already have a per-game record.
const EVENTS = [
  [/Midwest Mixfest 2026/i, /^Midwest Mixfest '26$/],
  [/Roundhouse 2026/i, /^Roundhouse 2026$/],
  [/First Attack 2026/i, /^First Attack 2026$/],
  [/F2CON/i, /^F2CON 2026$/],
  [/CEO 2026/i, /^CEO 2026$/],
  [/ParagOnline GGST AWT/i, /^AWT 2026-2027 Silver Ranking Event: ParagOnline$/],
  [/GGST AWT/i, /^AWT 2026-2027 Silver Ranking Event: TNS$/],
];

function weeklyName(v) {
  let m;
  if (/EMEA/.test(v.title)) return 'ParagOnline Avatar Legends EMEA';
  if (/Age of Doom/.test(v.title)) return 'TNS Takeover: Age of Doom';
  if ((m = v.title.match(/Flow State #(\d+)/i))) return `TNS Flow State #${m[1]}`;
  if (!(m = v.title.match(/#(\d+)( RELOAD)?/))) return null;
  const org = v.channel === 'PARAGONFGC' ? 'ParagOnline' : 'TNS';
  return `${org} ${v.game.label} #${m[1]}${m[2] ? ' Reload' : ''}`;
}

// Same labels the existing clips use.
function roundLabel(raw) {
  if (!raw) return null;
  const r = raw.split(' – ')[0].trim();
  if (/grand final/i.test(r)) return /reset/i.test(raw) ? 'Grand Finals (Bracket Reset)' : 'Grand Finals';
  if (/^final battle$/i.test(r)) return 'Grand Finals';
  if (/losers? r1/i.test(r)) return 'Losers Round 1';
  const side = /^winner/i.test(r) ? 'Winners' : /^loser/i.test(r) ? 'Losers' : null;
  if (!side) return null;
  if (/quarter/i.test(r)) return `${side} Quarter`;
  if (/semi/i.test(r)) return `${side} Semi`;
  return /final/i.test(r) ? `${side} Final` : null;
}

function parseFile(text) {
  const videos = [];
  let channel; let game; let v;
  text.split(/\r?\n/).forEach((line, i) => {
    let m;
    if ((m = line.match(/^(TAMPANEVERSLEEPS|PARAGONFGC) – (.+)$/))) {
      channel = m[1]; game = GAMES[m[2].trim()];
      if (!game) throw new Error(`Unknown game section: ${line}`);
    } else if (line.startsWith('## ')) {
      v = { channel, game, title: line.slice(3).trim(), rows: [] };
      videos.push(v);
    } else if ((m = line.match(/^(\d{4}-\d\d-\d\d) · https:\/\/youtu\.be\/([\w-]+)/))) {
      v.date = new Date(`${m[1]}T00:00:00.000Z`); v.videoId = m[2];
    } else if ((m = line.match(/^((?:\d+:)?\d+:\d\d)\s+(.+)$/))) {
      v.rows.push({ line: i + 1, start: m[1], text: m[2].trim() });
    }
  });
  return videos;
}

function parseSide(side, game) {
  let s = side.replace(/\(Fullbright form\)/i, '').trim();
  const m = s.match(/^(.*?)\s*\(([^()]*)\)$/);
  if (!m || !m[1].trim()) return null;
  const names = game.title === '2XKO' ? m[1].split(/\s+\/\s+/).map((x) => x.trim()) : [m[1].trim()];
  const chars = m[2].replace(/ – .*$/, '').split(/\s*[,/;]\s*|\s+-\s*/).map((x) => x.trim()).filter(Boolean);
  return { names, chars };
}

function parseRow(row, game) {
  let t = row.text;
  // This player's name contains parentheses and the character is in brackets.
  t = t.replace('(catsmile) [Cammy]', '[catsmile] (Cammy)');
  let round = null;
  const b = t.match(/\s*\[([^\]]+)\]$/);
  if (b) { round = b[1]; t = t.slice(0, b.index); }
  if (/not shown on stream|no games played/i.test(round || '')) return { skip: 'set was not played/shown' };
  t = t.replace(/\)\s*(?:-\s*(?:Top 8 )?Tiebreaker|-put match first|lost first match)$/i, ')');
  const vs = t.match(/^(.+\))\s+vs\.?\s+(.+)$/i);
  if (!vs) return { skip: 'a side has no named player/character' };
  const sides = [parseSide(vs[1], game), parseSide(vs[2], game)];
  if (!sides[0] || !sides[1]) return { skip: 'a side has no named player/character' };
  sides.forEach((s) => { s.names = s.names.map((n) => n.replace('[catsmile]', '(catsmile)')); });
  return { sides, round };
}

async function undo(file, commit) {
  const man = JSON.parse(fs.readFileSync(file, 'utf8'));
  await db.connect();
  const conn = mongoose.connection.db;
  const oid = (a) => a.map((x) => new mongoose.Types.ObjectId(x));
  for (const [coll, ids] of [['tournament-matches', man.clips], ['tournaments', man.tournaments], ['players', man.players]]) {
    if (commit) {
      const r = await conn.collection(coll).deleteMany({ _id: { $in: oid(ids) } });
      console.log(`${coll}: deleted ${r.deletedCount}`);
    } else console.log(`${coll}: would delete ${ids.length}`);
  }
  await db.disconnect();
}

async function main() {
  const args = process.argv.slice(2);
  const commit = args.includes('--commit');
  if (args[0] === '--undo') return undo(args[1], commit);
  const file = args.find((a) => !a.startsWith('--'));
  if (!file) throw new Error('Pass the timestamps file');
  console.log(`=== import clip timestamps (${commit ? 'COMMIT' : 'DRY RUN'}) ===`);

  const videos = parseFile(fs.readFileSync(file, 'utf8'));
  await db.connect();
  const conn = mongoose.connection.db;
  const games = await conn.collection('games').find({}).project({ Title: 1 }).toArray();
  const characters = await conn.collection('characters').find({}).project({ Name: 1, GameId: 1 }).toArray();
  const players = await conn.collection('players').find({}).project({ Name: 1, Slug: 1, MatchupAppearance: 1 }).toArray();
  const tournaments = await conn.collection('tournaments').find({}).project({ Name: 1, EventDate: 1, EndDate: 1, GameId: 1, Games: 1, Location: 1, Tier: 1, Image: 1 }).toArray();
  const existing = new Set((await conn.collection('tournament-matches')
    .find({ VideoUrl: { $in: videos.map((v) => v.videoId) } }).project({ VideoUrl: 1, ClipStart: 1 }).toArray())
    .map((c) => `${c.VideoUrl}|${c.ClipStart}`));

  const index = (key) => {
    const m = new Map();
    players.forEach((p) => { const k = key(p.Name); if (k) (m.get(k) || m.set(k, []).get(k)).push(p); });
    return m;
  };
  const byName = index(lc);
  const byAlnum = index(alnum);
  const now = new Date();
  const newPlayers = new Map();
  const report = { skipped: [], unknownCharacters: {}, duplicateNames: {}, looseMatches: {}, nearMisses: [], tournaments: [] };

  // Several records can share a name; take the most-used one and report it.
  function pick(list, name) {
    if (list.length === 1) return list[0];
    report.duplicateNames[name] = list.map((p) => `${p._id} (${p.MatchupAppearance || 0})`);
    return list.slice().sort((a, b) => (b.MatchupAppearance || 0) - (a.MatchupAppearance || 0)
      || String(a._id).localeCompare(String(b._id)))[0];
  }
  function resolvePlayer(rawName) {
    const name = PLAYER_ALIASES[lc(rawName)] || rawName;
    if (byName.has(lc(name))) return pick(byName.get(lc(name)), name);
    const k = alnum(name) || lc(name);
    // Too short to trust once punctuation is gone ("Q" would match --Q--).
    if (k.length >= 5 && byAlnum.has(k)) {
      const p = pick(byAlnum.get(k), name);
      report.looseMatches[name] = p.Name;
      return p;
    }
    if (!newPlayers.has(k)) {
      const base = name.toLowerCase().replace(/ /g, '').replace('-', '').replace('_', '');
      newPlayers.set(k, {
        _id: new mongoose.Types.ObjectId(), Name: name,
        Slug: `${base}-${Math.floor(1000 + Math.random() * 9000)}`,
        MatchupAppearance: 0, GamesPlayed: [], AccountId: null, createdAt: now, updatedAt: now,
      });
    }
    return newPlayers.get(k);
  }

  const newTournaments = [];
  const clips = [];
  let already = 0;

  for (const v of videos) {
    const skip = SKIP_VIDEOS.find(([re]) => re.test(v.title));
    if (skip) { report.skipped.push(`${v.title}: whole video (${v.rows.length} lines), ${skip[1]}`); continue; }

    const gameDoc = games.find((g) => g.Title === v.game.title);
    const charMap = new Map(characters.filter((c) => String(c.GameId) === String(gameDoc._id)).map((c) => [alnum(c.Name), c._id]));
    const aliases = ALIASES[v.game.title];
    const event = EVENTS.find(([re]) => re.test(v.title));
    const name = event ? null : weeklyName(v);
    if (!event && !name) throw new Error(`Cannot work out the event for "${v.title}"`);

    const sameGame = (t) => String(t.GameId || (t.Games || [])[0]) === String(gameDoc._id);
    const found = tournaments.concat(newTournaments).filter((t) => sameGame(t)
      && (event ? event[1].test(t.Name) : lc(t.Name) === lc(name))
      && Math.abs(new Date(t.EventDate) - v.date) <= 10 * DAY);
    if (found.length > 1) throw new Error(`Ambiguous tournament for "${v.title}"`);
    let tour = found[0];
    if (!tour) {
      // A major whose record for THIS game is missing: copy name/date/place from
      // the same event's records for other games.
      const sibling = event && tournaments.find((t) => event[1].test(t.Name) && Math.abs(new Date(t.EventDate) - v.date) <= 10 * DAY);
      if (event && !sibling) throw new Error(`No record for "${v.title}"`);
      // Uploads go up the day after the event (true of every one that can be checked).
      const eventDate = new Date(v.date.getTime() - DAY);
      tour = {
        _id: new mongoose.Types.ObjectId(), Name: name, Games: [gameDoc._id], GameId: gameDoc._id,
        EventDate: eventDate, EndDate: eventDate, Location: 'North America', Tier: 4,
        IsFinished: true, BracketFilters: [], createdAt: now, updatedAt: now,
      };
      if (sibling) ['Name', 'EventDate', 'EndDate', 'Location', 'Tier', 'Image'].forEach((k) => { if (sibling[k] != null) tour[k] = sibling[k]; });
      if (/EMEA/.test(name)) tour.Location = 'Europe';
      newTournaments.push(tour);
    }
    // One weekly can span two uploads; the earlier one dates it.
    if (newTournaments.includes(tour) && !event && v.date - DAY < tour.EventDate) {
      tour.EventDate = new Date(v.date - DAY); tour.EndDate = tour.EventDate;
    }
    report.tournaments.push(`${newTournaments.includes(tour) ? 'NEW   ' : 'EXISTS'} ${tour.EventDate.toISOString().slice(0, 10)} ${tour.Name} [${v.game.title}] <- ${v.title}`);

    // A dedicated "Top 8" upload is all top 8; a "Pools Top 8" one is mixed, so
    // there only the sets carrying a round label are known to be top 8.
    const stage = /pools|top 192|wave/i.test(v.title) ? null
      : (v.title.match(/top (\d+)/i) || [])[1] ? `Top ${v.title.match(/top (\d+)/i)[1]}` : null;
    const poolsOnly = /pools/i.test(v.title) && !/top \d+/i.test(v.title);

    v.rows.forEach((row, i) => {
      const parsed = parseRow(row, v.game);
      if (parsed.skip) { report.skipped.push(`line ${row.line}: ${row.text} (${parsed.skip})`); return; }
      if (existing.has(`${v.videoId}|${row.start}`)) { already += 1; return; }
      const teams = parsed.sides.map((side, si) => {
        const ids = [];
        side.chars.forEach((c, ci) => {
          const k = alnum(c);
          if (!k || FUSES.has(k)) return;
          const id = charMap.get(alnum(aliases[k] || c));
          if (id) { if (!ids.some((x) => String(x) === String(id))) ids.push(id); return; }
          // Avatar Legends lists the assist after the character; not stored.
          if (v.game.title === 'Avatar Legends' && ci > 0) return;
          const key = `${v.game.title}: ${c}`;
          (report.unknownCharacters[key] = report.unknownCharacters[key] || []).push(row.line);
        });
        // Duos: first champion to player 1, the rest to player 2.
        return side.names.map((n, ni) => ({
          Id: resolvePlayer(n)._id, Slot: si + 1 + ni,
          CharacterIds: side.names.length === 1 ? ids : ni === 0 ? ids.slice(0, 1) : ids.slice(1),
        }));
      });
      const round = roundLabel(parsed.round);
      const doc = {
        _id: new mongoose.Types.ObjectId(), TournamentId: tour._id, GameId: gameDoc._id,
        VideoUrl: v.videoId, VideoPlatform: 'Youtube', Team1Players: teams[0], Team2Players: teams[1],
        ClipStart: row.start, ClipEnd: i + 1 < v.rows.length ? v.rows[i + 1].start : '',
        createdAt: now, updatedAt: now, __v: 0,
      };
      const notes = round ? 'Top 8' : stage || (poolsOnly ? 'Pools' : null);
      if (notes) doc.Notes = notes;
      if (round) doc.SecondaryNotes = round;
      clips.push(doc);
    });
  }

  const names = players.map((p) => p.Name).filter(Boolean);
  if (newPlayers.size) {
    newPlayers.forEach((p) => {
      const { bestMatch } = stringSimilarity.findBestMatch(lc(p.Name), names.map(lc));
      if (bestMatch.rating >= 0.75) report.nearMisses.push(`${p.Name} ~ ${bestMatch.target} (${bestMatch.rating.toFixed(2)})`);
    });
  }
  report.newPlayers = [...newPlayers.values()].map((p) => p.Name);
  report.totals = {
    videos: videos.length, clips: clips.length, alreadyImported: already,
    newTournaments: newTournaments.length,
    existingTournaments: new Set(clips.map((c) => String(c.TournamentId))).size - newTournaments.length,
    newPlayers: newPlayers.size,
  };

  fs.mkdirSync(LOGS, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const reportPath = path.join(LOGS, `clip-import-report_${stamp}.json`);
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(report.totals, `\nreport: ${reportPath}`);

  if (commit && clips.length) {
    const manifest = path.join(LOGS, `clip-import-manifest_${stamp}.json`);
    // Written first, so an interrupted run can still be undone.
    fs.writeFileSync(manifest, JSON.stringify({
      players: [...newPlayers.values()].map((p) => p._id),
      tournaments: newTournaments.map((t) => t._id),
      clips: clips.map((c) => c._id),
    }));
    if (newPlayers.size) await conn.collection('players').insertMany([...newPlayers.values()]);
    if (newTournaments.length) await conn.collection('tournaments').insertMany(newTournaments);
    const r = await conn.collection('tournament-matches').insertMany(clips);
    console.log(`inserted ${r.insertedCount} clips\nundo manifest: ${manifest}`);
  } else if (!commit) console.log('Dry run: nothing changed. Re-run with --commit.');
  if (process.env.DUMP) fs.writeFileSync(process.env.DUMP, JSON.stringify({ clips, newTournaments, newPlayers: [...newPlayers.values()] }));
  await db.disconnect();
}

main().catch((e) => { console.error(e.message); process.exit(1); });
