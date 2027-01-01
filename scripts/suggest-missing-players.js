// Preview: who are the players whose page was deleted, in tournament videos?
// See src/matching/suggest-missing-players.js for how names are found.
// Reads the database and the public YouTube pages of the recordings. Never
// writes to the database; the list goes to logs/.
//
// Usage:
//   node scripts/suggest-missing-players.js            # write the list
//   node scripts/suggest-missing-players.js --check    # measure accuracy on known players
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const db = require('../src/db/connection');
const { suggestMissingPlayers, similar, alnum, clean } = require('../src/matching/suggest-missing-players');

const LOGS = path.join(__dirname, '..', 'logs');
const CACHE = path.join(LOGS, 'video-details.json');
const key = (x) => (x == null ? '' : String(x));

async function videoDetails(urls) {
  fs.mkdirSync(LOGS, { recursive: true });
  const cache = fs.existsSync(CACHE) ? JSON.parse(fs.readFileSync(CACHE, 'utf8')) : {};
  const todo = urls.filter((u) => !cache[u]);
  const one = async (id) => {
    try {
      const { data } = await axios.get('https://www.youtube.com/watch', { params: { v: id }, timeout: 15000, headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'en' } });
      const d = data.match(/"shortDescription":"((?:[^"\\]|\\.)*)"/);
      if (!d) return;
      cache[id] = {
        start: (data.match(/"startTimestamp":"([^"]+)"/) || [])[1] || null,
        length: Number((data.match(/"lengthSeconds":"(\d+)"/) || [])[1]) || null,
        description: JSON.parse(`"${d[1]}"`),
      };
    } catch (e) { console.log(`  could not read ${id}: ${e.message}`); }
  };
  for (let i = 0; i < todo.length; i += 4) await Promise.all(todo.slice(i, i + 4).map(one));
  if (todo.length) fs.writeFileSync(CACHE, JSON.stringify(cache));
  return cache;
}

async function load() {
  const c = (n) => db.mongoose.connection.db.collection(n);
  const list = await c('players').find({}, { projection: { Name: 1 } }).toArray();
  const players = new Map(list.map((p) => [key(p._id), p.Name]));
  const all = await c('tournament-matches').find({}, { projection: { VideoUrl: 1, TournamentId: 1, GameId: 1, ClipStart: 1, ClipEnd: 1, Team1Players: 1, Team2Players: 1 } }).toArray();
  const isMissing = (v) => [...(v.Team1Players || []), ...(v.Team2Players || [])].some((p) => !players.has(key(p.Id)));
  const urls = new Set(all.filter(isMissing).map((v) => v.VideoUrl));
  const videos = all.filter((v) => urls.has(v.VideoUrl));
  const inThese = { TournamentId: { $in: [...new Map(videos.filter((v) => v.TournamentId).map((v) => [key(v.TournamentId), v.TournamentId])).values()] } };
  const [entrants, sets, tournaments, games, details] = await Promise.all([
    c('tournament-entrants').find(inThese, { projection: { TournamentId: 1, RawName: 1, PlayerId: 1, StartggPlayerId: 1 } }).toArray(),
    c('tournament-sets').find(inThese, { projection: { TournamentId: 1, Entrant1Id: 1, Entrant2Id: 1, CompletedAt: 1 } }).toArray(),
    c('tournaments').find({ _id: inThese.TournamentId }, { projection: { Name: 1 } }).toArray(),
    c('games').find({}, { projection: { Title: 1 } }).toArray(),
    videoDetails([...urls]),
  ]);
  const brackets = new Map();
  for (const s of sets) {
    const k = key(s.TournamentId);
    if (!brackets.has(k)) brackets.set(k, { entrants: [], sets: [] });
    brackets.get(k).sets.push(s);
  }
  for (const e of entrants) if (brackets.has(key(e.TournamentId))) brackets.get(key(e.TournamentId)).entrants.push(e);
  return { players, videos, brackets, details, affected: all.filter(isMissing), tournaments: new Map(tournaments.map((t) => [key(t._id), t.Name])), games: new Map(games.map((g) => [key(g._id), g.Title])) };
}

// Hides a fifth of the known players at a time and compares the answers.
function measure(data, useDescriptions) {
  const details = useDescriptions ? data.details : Object.fromEntries(Object.entries(data.details).map(([k, d]) => [k, { ...d, description: '' }]));
  const ids = [...new Set(data.videos.flatMap((v) => [...(v.Team1Players || []), ...(v.Team2Players || [])].map((p) => key(p.Id))))].filter((id) => data.players.has(id)).sort();
  const score = {};
  const wrong = [];
  for (let fold = 0; fold < 5; fold++) {
    const hidden = new Set(ids.filter((_, i) => i % 5 === fold));
    const players = new Map([...data.players].filter(([id]) => !hidden.has(id)));
    const brackets = new Map([...data.brackets].map(([k, b]) => [k, { sets: b.sets, entrants: b.entrants.map((e) => (hidden.has(key(e.PlayerId)) ? { ...e, PlayerId: null } : e)) }]));
    for (const r of suggestMissingPlayers({ ...data, players, brackets, details }).rows) {
      if (!hidden.has(r.missingId)) continue;
      const k = r.name ? `${r.evidence}, ${r.sure ? 'sure' : 'unsure'}` : 'no suggestion';
      const s = score[k] = score[k] || { total: 0, right: 0 };
      s.total++;
      if (!r.name) continue;
      const truth = data.players.get(r.missingId);
      const linked = r.entrant && (data.brackets.get(key(r.video.TournamentId)).entrants.find((e) => key(e._id) === key(r.entrant._id)) || {}).PlayerId;
      if (similar(r.name, truth) >= 0.6 || key(linked) === r.missingId) s.right++;
      else if (r.sure) wrong.push(`${r.evidence}: said "${r.name}", page is "${truth}"  ${r.line || ''}`);
    }
  }
  return { score, wrong };
}

const csv = (rows) => '\uFEFF' + rows.map((r) => r.map((x) => `"${String(x == null ? '' : x).replace(/^([=+@-])/, "'$1").replace(/"/g, '""')}"`).join(',')).join('\r\n');

async function main() {
  await db.connect();
  const data = await load();
  await db.disconnect();
  if (process.argv.includes('--check')) {
    for (const [label, on] of [['with descriptions', true], ['bracket times only', false]]) {
      const { score, wrong } = measure(data, on);
      console.log(`\n${label}`); console.table(score);
      console.log(`sure but wrong: ${wrong.length}`); [...new Set(wrong)].slice(0, 40).forEach((w) => console.log('  ', w));
    }
    return;
  }

  const { rows, check, skipped } = suggestMissingPlayers(data);
  const pages = new Map();
  for (const [id, name] of data.players) { const k = alnum(name); if (k) pages.set(k, [...(pages.get(k) || []), { id, name }]); }
  // Where the videos would go: the page the bracket account is linked to, else
  // the one page with that name, else a new page.
  const pageFor = (r) => {
    if (!r.name) return { kind: '' };
    if (r.entrant && r.entrant.PlayerId && data.players.has(key(r.entrant.PlayerId))) return { kind: 'existing page', id: key(r.entrant.PlayerId), name: data.players.get(key(r.entrant.PlayerId)) };
    const same = pages.get(alnum(clean(r.name))) || [];
    if (same.length === 1) return { kind: 'page with the same name', ...same[0] };
    return same.length ? { kind: `${same.length} pages with the same name` } : { kind: 'new page' };
  };
  for (const r of rows) {
    r.page = pageFor(r);
    r.sureness = !r.name ? 'Not found' : !r.sure ? 'Check' : r.evidence === 'bracket' ? 'Bracket time only' : r.metInBracket ? 'Description and bracket agree' : 'Description only';
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const order = ['Description and bracket agree', 'Description only', 'Bracket time only', 'Check', 'Not found'];
  rows.sort((a, b) => order.indexOf(a.sureness) - order.indexOf(b.sureness) || key(a.name).localeCompare(key(b.name)));
  const start = (r) => String(r.video.ClipStart);
  const out = path.join(LOGS, `missing-players-preview-${stamp}`);
  fs.writeFileSync(`${out}.csv`, csv([
    ['How sure', 'Suggested name', 'Goes to', 'Page name', 'Playing against', 'Event', 'Game', 'Clip start', 'Found by', 'Description line', 'Other names seen', 'Video', 'Missing ID', 'Match ID', 'Page ID'],
    ...rows.map((r) => [r.sureness, r.name, r.page.kind, r.page.name, data.players.get(r.opponentId) || '(also missing)', data.tournaments.get(key(r.video.TournamentId)), data.games.get(key(r.video.GameId)), start(r), r.evidence, r.line, (r.others || []).join(' / '), `https://youtu.be/${r.video.VideoUrl}`, r.missingId, key(r.video._id), r.page.id]),
  ]));
  fs.writeFileSync(`${out}.json`, JSON.stringify(rows.map((r) => ({ matchId: key(r.video._id), side: r.side, missingId: r.missingId, name: r.name, sureness: r.sureness, evidence: r.evidence, page: r.page, entrantId: r.entrant ? key(r.entrant._id) : null, line: r.line, others: r.others, event: data.tournaments.get(key(r.video.TournamentId)) || null })), null, 1));

  const people = {}; rows.forEach((r) => { const p = people[r.sureness] = people[r.sureness] || { slots: 0, ids: new Set() }; p.slots++; p.ids.add(r.missingId); });
  console.log(`Videos with a missing player: ${data.affected.length} (${skipped} team videos in these recordings not covered)`);
  console.table(Object.fromEntries(order.filter((k) => people[k]).map((k) => [k, { 'player slots': people[k].slots, 'missing ids': people[k].ids.size }])));
  const byVideo = new Map(); rows.forEach((r) => byVideo.set(key(r.video._id), [...(byVideo.get(key(r.video._id)) || []), r]));
  const good = (v) => v.every((r) => r.name && r.sure);
  const split = (f) => { const a = [...byVideo.values()].filter(f); return `${a.filter(good).length} of ${a.length}`; };
  console.log('Videos with every missing player named (not counting Check):', split(() => true));
  console.log('  events with a saved bracket:', split((v) => data.brackets.has(key(v[0].video.TournamentId))), '| without:', split((v) => !data.brackets.has(key(v[0].video.TournamentId))));
  console.log('Different names among them:', new Set(rows.filter((r) => r.name && r.sure).map((r) => alnum(r.name))).size);
  const where = {}; const seen = new Set(); rows.filter((r) => r.sure && !seen.has(r.missingId) && seen.add(r.missingId)).forEach((r) => { where[r.page.kind] = (where[r.page.kind] || 0) + 1; });
  console.log('Where the named ids would go:', where);
  console.log(`Known players compared with the descriptions: ${check.agree} agree, ${check.disagree.length} do not`);
  const ev = {}; rows.filter((r) => r.sureness === 'Not found' || r.sureness === 'Check').forEach((r) => { const k = data.tournaments.get(key(r.video.TournamentId)) + ' / ' + data.games.get(key(r.video.GameId)); ev[k] = (ev[k] || 0) + 1; });
  console.log('Not named, by event:', Object.entries(ev).sort((a, b) => b[1] - a[1]).slice(0, 14));
  console.log(`Saved ${out}.csv and .json. Nothing was changed in the database.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
