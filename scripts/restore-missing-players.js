// Brings back the players whose pages were deleted, from the list written by
// scripts/suggest-missing-players.js. Rows marked Check or Not found are left out.
//
//   node scripts/restore-missing-players.js               # list the changes only
//   node scripts/restore-missing-players.js --apply       # save them
//   node scripts/restore-missing-players.js --undo <logs/restored-players-….json>
//
//   --skip <missing id>,…   leave these alone
//   --decisions <file>      what to do with held players, as JSON:
//                           {"Name": {"join": "<page id>"}, "Other": {"create": "Page name"}}
//   --list <file>           another list than logs/missing-players-preview.json
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const db = require('../src/db/connection');
const { alnum, clean } = require('../src/matching/suggest-missing-players');
const { planRestoredPlayers } = require('../src/matching/plan-restored-players');
const { buildChanges, applyChanges, undoChanges } = require('../src/matching/restore-players');

const LOGS = path.join(__dirname, '..', 'logs');
const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? null : process.argv[i + 1]; };
const key = (x) => (x == null ? '' : String(x));
const oid = (id) => new db.mongoose.Types.ObjectId(String(id));
const col = (name) => db.mongoose.connection.db.collection(name);

// "DEGEN Stro" when the bracket says "Stro".
const withoutTeam = (name, entrant) => {
  const short = clean(entrant);
  return name && alnum(short) && alnum(name) !== alnum(short) && name.toLowerCase().endsWith(` ${short.toLowerCase()}`) ? short : name;
};

async function together(work) {
  const session = await db.mongoose.connection.startSession();
  try { return await session.withTransaction(() => work({ col, oid, options: { session } })); } finally { await session.endSession(); }
}

async function load() {
  const list = JSON.parse(fs.readFileSync(arg('list') || path.join(LOGS, 'missing-players-preview.json'), 'utf8'));
  const entrantIds = [...new Set(list.map((r) => r.entrantId).filter(Boolean))].map(oid);
  const [players, entrants, videos, linked, tournaments, games, online] = await Promise.all([
    col('players').find({}, { projection: { Name: 1, Slug: 1 } }).toArray(),
    col('tournament-entrants').find({ _id: { $in: entrantIds } }, { projection: { RawName: 1, PlayerId: 1, NotPlayerId: 1, StartggPlayerId: 1 } }).toArray(),
    col('tournament-matches').find({}, { projection: { GameId: 1, 'Team1Players.Id': 1, 'Team2Players.Id': 1 } }).toArray(),
    col('tournament-entrants').aggregate([{ $match: { PlayerId: { $ne: null } } }, { $group: { _id: '$PlayerId', accounts: { $addToSet: '$StartggPlayerId' }, tournaments: { $addToSet: '$TournamentId' } } }]).toArray(),
    col('tournaments').find({}, { projection: { GameId: 1 } }).toArray(),
    col('games').find({}, { projection: { Title: 1 } }).toArray(),
    col('matches').find({}, { projection: { GameId: 1, 'Team1Players.Id': 1, 'Team2Players.Id': 1 } }).toArray(),
  ]);
  const pages = new Map(players.map((p) => [key(p._id), { id: key(p._id), name: p.Name, accounts: new Set(), games: new Set() }]));
  const gameOf = new Map(tournaments.map((t) => [key(t._id), key(t.GameId)]));
  for (const l of linked) {
    const p = pages.get(key(l._id));
    if (!p) continue;
    l.accounts.filter((a) => a != null).forEach((a) => p.accounts.add(String(a)));
    l.tournaments.forEach((t) => { if (gameOf.get(key(t))) p.games.add(gameOf.get(key(t))); });
  }
  const sides = (v) => [(v.Team1Players || []), (v.Team2Players || [])];
  for (const v of [...videos, ...online]) for (const s of sides(v).flat()) { const p = pages.get(key(s.Id)); if (p && v.GameId) p.games.add(key(v.GameId)); }
  const byId = new Map(videos.map((v) => [key(v._id), v]));
  const entrant = new Map(entrants.map((e) => [key(e._id), e]));
  const rows = []; let stale = 0;
  for (const r of list) {
    const v = byId.get(r.matchId);
    const s = v && sides(v);
    if (!v || !s[r.side][0] || key(s[r.side][0].Id) !== r.missingId || pages.has(r.missingId)) { stale++; continue; }
    const e = entrant.get(r.entrantId) || {};
    rows.push({
      ...r, name: withoutTeam(r.name, e.RawName), gameId: key(v.GameId), opponentId: key((s[1 - r.side][0] || {}).Id), account: e.StartggPlayerId,
      linkedTo: pages.has(key(e.PlayerId)) ? key(e.PlayerId) : null, notPage: key(e.NotPlayerId) || null,
    });
  }
  return { rows, stale, pages, slugs: new Set(players.map((p) => p.Slug)), allVideos: videos, games: new Map(games.map((g) => [key(g._id), g.Title])) };
}

const csv = (rows) => '\uFEFF' + rows.map((r) => r.map((x) => `"${String(x == null ? '' : x).replace(/^([=+@-])/, "'$1").replace(/"/g, '""')}"`).join(',')).join('\r\n');

async function main() {
  await db.connect();
  if (arg('undo')) {
    const r = await together((ctx) => undoChanges(JSON.parse(fs.readFileSync(arg('undo'), 'utf8')), ctx));
    console.log(`Put back ${r.back} video spot(s) and removed ${r.removed} page(s).`);
    if (r.kept.length) console.log(`Kept, something new is linked to them: ${r.kept.join(', ')}`);
    return;
  }

  const { rows, stale, pages, slugs, allVideos, games } = await load();
  const decisions = arg('decisions') ? JSON.parse(fs.readFileSync(arg('decisions'), 'utf8')) : {};
  const plan = planRestoredPlayers({ rows, pages: [...pages.values()], skip: new Set((arg('skip') || '').split(',').filter(Boolean)), decisions });
  const unused = Object.keys(decisions).filter((n) => plan.hold.some((g) => g.name === n) || ![...plan.create, ...plan.join].some((g) => g.names.includes(n) || g.name === n));
  if (unused.length) throw new Error(`decisions that were not used: ${unused.join(', ')}`);
  const changes = buildChanges(plan, rows, { slugs });

  // What the site would look like afterwards.
  const fixed = new Set([...plan.create, ...plan.join].flatMap((g) => g.ids));
  const spots = allVideos.map((v) => [...(v.Team1Players || []), ...(v.Team2Players || [])].map((p) => key(p.Id)).filter((id) => !pages.has(id))).filter((m) => m.length);
  const sum = (groups, f) => groups.reduce((n, g) => n + g[f].length, 0);
  console.log(`New pages: ${plan.create.length} (covering ${sum(plan.create, 'ids')} missing ids, ${sum(plan.create, 'videos')} video spots)`);
  console.log(`Joined to existing pages: ${plan.join.length} (${sum(plan.join, 'ids')} missing ids, ${sum(plan.join, 'videos')} video spots)`);
  console.log(`Held back: ${plan.hold.length} (${sum(plan.hold, 'ids')} missing ids, ${sum(plan.hold, 'videos')} video spots)`);
  const why = {}; plan.hold.forEach((g) => { why[g.reason] = (why[g.reason] || 0) + 1; }); console.table(why);
  console.log(`Video spots edited: ${changes.videos.length}. The rest work again because their page comes back under its old id.`);
  console.log(`Videos with a missing player: ${spots.length} now, ${spots.filter((m) => m.some((id) => !fixed.has(id))).length} afterwards`);
  if (stale) console.log(`Ignored ${stale} row(s) that changed since the list was made`);

  const out = path.join(LOGS, 'restore-players-plan.csv');
  const line = (action) => (g) => [action, g.name, g.page && g.page.name, g.reason || g.why, g.videos.length, g.ids.length, g.names.filter((n) => n !== g.name).join(' / '), g.games.map((x) => games.get(x)).join(' / '), g.events.join(' / '), g.evidence.join(' / '), g.ids.join(' ')];
  const order = (a, b) => b.videos.length - a.videos.length || a.name.localeCompare(b.name);
  fs.writeFileSync(out, csv([['Action', 'Name', 'Existing page', 'Why', 'Videos', 'Missing IDs', 'Other spellings', 'Games', 'Events', 'How sure', 'IDs'],
    ...plan.hold.sort(order).map(line('Held back')), ...plan.join.sort(order).map(line('Join page')), ...plan.create.sort(order).map(line('New page'))]));
  console.log(`Full list: ${out}`);
  if (!process.argv.includes('--apply')) { console.log('\nNothing was changed. Add --apply to save.'); return; }

  const file = path.join(LOGS, `restored-players-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify(changes, null, 1));
  await together((ctx) => applyChanges(changes, ctx));
  console.log(`\nSaved. To undo: node scripts/restore-missing-players.js --undo ${file}`);
}

main().catch((err) => { console.error(err.message); process.exitCode = 1; }).finally(() => db.disconnect());
