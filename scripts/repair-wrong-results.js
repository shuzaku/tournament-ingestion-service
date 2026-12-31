// Fixes tournaments that hold another event's results (see src/startgg/pick-event.js
// for why that happened).
//
//   node scripts/repair-wrong-results.js download <folder>
//
//   node scripts/repair-wrong-results.js prepare <folder>
//   node scripts/repair-wrong-results.js apply <folder>
//
// download reads each tournament's right results from start.gg into the folder.
// prepare links their players and writes rows.json, the exact rows to save, for
// checking and for trying the rankings with. Neither changes the site.
// apply backs up what is there now into the folder, then replaces it, one
// tournament at a time: each is replaced completely or not at all.
// <folder>/plan.json lists the tournaments:
//   relink: [{ id, page, rightEvent }]      use this event instead
//   stages: [{ id, page, rightEvent, groups }]  use only these pools of the event
//   clear:  [{ id, page }]                  not on start.gg, so just remove the results
//                                          (status: 'discovered' has the import look for it again)
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');

const { gql } = require('../src/startgg/client');
const { fetchEntrantNodes, extractStartggPlayerId } = require('../src/startgg/fetch-bracket');
const { parseDisplayScore } = require('../src/startgg/parse-score');
const { buildIndex, choosePlayer } = require('../src/matching/choose-player');
const db = require('../src/db/connection');

const { mongoose } = db;
const { EJSON } = mongoose.mongo.BSON;
const RESULTS = ['tournament-entrants', 'tournament-standings', 'tournament-sets'];
const collection = (name) => mongoose.connection.db.collection(name);
const oid = (id) => new mongoose.Types.ObjectId(id);
const read = (folder, name) => EJSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'));

async function pages(read) {
  const nodes = [];
  for (let page = 1; ; page += 1) {
    const block = await read(page);
    if (!block) return nodes; // an event that hasn't started
    nodes.push(...block.nodes);
    if (block.nodes.length === 0 || nodes.length >= block.pageInfo.total) return nodes;
  }
}

async function downloadEvent(eventId, groups) {
  const head = await gql(
    'query($e: ID!) { event(id: $e) { id name state numEntrants startAt videogame { id name } tournament { id name slug } slug } }',
    { e: eventId }
  );
  const filters = groups ? { phaseGroupIds: groups } : null;
  const entrants = (await fetchEntrantNodes({ StartggEventId: eventId })).map((n) => {
    const first = (n.participants && n.participants[0]) || {};
    return { id: Number(n.id), participant: first.id ? Number(first.id) : null, account: extractStartggPlayerId(n), name: first.gamerTag || 'Unknown' };
  });
  const standings = (await pages(async (page) => (await gql(
    'query($e: ID!, $p: Int!) { event(id: $e) { standings(query: { page: $p, perPage: 100 }) { pageInfo { total } nodes { placement entrant { id } } } } }',
    { e: eventId, p: page }
  )).event.standings)).filter((n) => n.entrant).map((n) => ({ entrant: Number(n.entrant.id), placement: n.placement }));
  const sets = (await pages(async (page) => (await gql(
    `query($e: ID!, $p: Int!, $f: SetFilters) { event(id: $e) { sets(page: $p, perPage: 75, sortType: STANDARD, filters: $f) {
      pageInfo { total } nodes { id fullRoundText winnerId completedAt displayScore slots { entrant { id name } } } } } }`,
    { e: eventId, p: page, f: filters }
  )).event.sets)).filter((n) => Number.isFinite(Number(n.id))).map((n) => {
    const slots = [0, 1].map((i) => (n.slots && n.slots[i] && n.slots[i].entrant) || {});
    return {
      id: Number(n.id), round: n.fullRoundText, winner: n.winnerId ? Number(n.winnerId) : null, completedAt: n.completedAt,
      entrants: slots.map((s) => (s.id ? Number(s.id) : null)), scores: parseDisplayScore(n.displayScore, slots[0].name, slots[1].name),
    };
  });
  const result = { event: head.event, entrants, standings, sets };
  return groups ? onlyGroups(result, groups) : result;
}

// One stage of an event. Whoever got furthest in the event also did in the
// stage; people who never left it are placed by their pool.
async function onlyGroups(result, groups) {
  const inStage = new Map();
  for (const group of groups) {
    const seeds = await pages(async (page) => (await gql(
      'query($g: ID!, $p: Int!) { phaseGroup(id: $g) { seeds(query: { page: $p, perPage: 200 }) { pageInfo { total } nodes { placement entrant { id } } } } }',
      { g: group, p: page }
    )).phaseGroup.seeds);
    seeds.filter((s) => s.entrant).forEach((s) => inStage.set(Number(s.entrant.id), s.placement));
  }
  const inEvent = new Map(result.standings.map((s) => [s.entrant, s.placement]));
  // A single pool has its own complete placements. With several, use the event's.
  const place = groups.length === 1 ? inStage : inEvent;
  const placed = [...inStage.keys()].filter((id) => place.get(id) != null);
  return {
    ...result,
    entrants: result.entrants.filter((e) => inStage.has(e.id)),
    standings: placed.map((id) => ({ entrant: id, placement: 1 + placed.filter((o) => place.get(o) < place.get(id)).length })),
  };
}

async function download(folder) {
  const plan = JSON.parse(fs.readFileSync(path.join(folder, 'plan.json'), 'utf8'));
  for (const t of [...plan.relink, ...plan.stages]) {
    const file = path.join(folder, `${t.id}.json`);
    if (fs.existsSync(file)) continue;
    const got = await downloadEvent(t.rightEvent, t.groups);
    fs.writeFileSync(file, JSON.stringify({ id: t.id, page: t.page, ...got }));
    console.log(`${t.page}: ${got.entrants.length} entrants, ${got.standings.length} placements, ${got.sets.length} sets, ${got.event.state}`);
  }
}

// Players as they would be known if the wrong results had never been saved.
async function loadPlayers(ids) {
  const [players, links, separated] = await Promise.all([
    collection('players').find({}).project({ Name: 1, Slug: 1 }).toArray(),
    collection('tournament-entrants').aggregate([
      { $match: { TournamentId: { $nin: ids }, StartggPlayerId: { $ne: null }, PlayerId: { $ne: null }, MatchMethod: { $in: ['manual', 'exact-name', 'exact-slug'] } } },
      { $group: { _id: { a: '$StartggPlayerId', p: '$PlayerId', m: '$MatchMethod' }, count: { $sum: 1 } } },
    ]).toArray(),
    collection('tournament-entrants').aggregate([
      { $match: { NotPlayerId: { $ne: null }, StartggPlayerId: { $ne: null } } },
      { $group: { _id: { a: '$StartggPlayerId', p: '$NotPlayerId' } } },
    ]).toArray(),
  ]);
  return buildIndex(
    players,
    links.map((l) => ({ startggPlayerId: l._id.a, playerId: l._id.p, matchMethod: l._id.m, count: l.count })),
    separated.map((s) => ({ startggPlayerId: s._id.a, playerId: s._id.p }))
  );
}

function buildRows(id, got, index) {
  const TournamentId = oid(id);
  const place = new Map(got.standings.map((s) => [s.entrant, s.placement]));
  const byEntrant = new Map();
  const entrants = got.entrants.map((e) => {
    const link = choosePlayer(index, e.name, e.account) || { playerId: null, confidence: 0, method: 'unmatched' };
    const row = {
      _id: new mongoose.Types.ObjectId(), TournamentId, Source: 'startgg', StartggEntrantId: e.id, StartggParticipantId: e.participant,
      StartggPlayerId: e.account, RawName: e.name, PlayerId: link.playerId, MatchConfidence: link.confidence, MatchMethod: link.method,
    };
    if (place.has(e.id)) row.FinalPlacement = place.get(e.id);
    byEntrant.set(e.id, row);
    return row;
  });
  const standings = got.standings.filter((s) => byEntrant.has(s.entrant)).map((s) => ({
    TournamentId, Source: 'startgg', EntrantId: byEntrant.get(s.entrant)._id, PlayerId: byEntrant.get(s.entrant).PlayerId, Placement: s.placement,
  }));
  const rowId = (entrant) => (byEntrant.has(entrant) ? byEntrant.get(entrant)._id : null);
  const sets = got.sets.map((s) => ({
    TournamentId, Source: 'startgg', StartggSetId: s.id, RoundText: s.round || null, Entrant1Id: rowId(s.entrants[0]), Entrant2Id: rowId(s.entrants[1]),
    Entrant1Score: s.scores[0], Entrant2Score: s.scores[1], WinnerEntrantId: rowId(s.winner), CompletedAt: s.completedAt ? new Date(s.completedAt * 1000) : null,
  }));
  return { 'tournament-entrants': entrants, 'tournament-standings': standings, 'tournament-sets': sets };
}

async function prepare(folder) {
  const plan = read(folder, 'plan.json');
  const everything = [...plan.relink, ...plan.stages, ...plan.clear];
  const index = await loadPlayers(everything.map((t) => oid(t.id)));
  const out = everything.map((t) => {
    if (!t.rightEvent) return { id: t.id, page: t.page, status: t.status || 'unmatched', rows: {} };
    const got = read(folder, `${t.id}.json`);
    const done = got.event.state === 'COMPLETED';
    return {
      id: t.id, page: t.page, status: done ? 'synced' : 'matched', rows: done ? buildRows(t.id, got, index) : {},
      event: { StartggId: Number(got.event.tournament.id), StartggEventId: Number(got.event.id), StartggSlug: got.event.slug },
    };
  });
  fs.writeFileSync(path.join(folder, 'rows.json'), EJSON.stringify(out, { relaxed: false }));
  for (const t of out) console.log(`${t.page}: ${t.status} ${RESULTS.map((c) => (t.rows[c] || []).length).join('/')}`);
}

async function apply(folder) {
  const work = read(folder, 'rows.json');
  const ids = work.map((t) => oid(t.id));
  const backup = { tournaments: await collection('tournaments').find({ _id: { $in: ids } }).toArray() };
  for (const name of RESULTS) backup[name] = await collection(name).find({ TournamentId: { $in: ids } }).toArray();
  if (backup.tournaments.length !== work.length) throw new Error(`found ${backup.tournaments.length} of ${work.length} tournaments`);
  fs.writeFileSync(path.join(folder, 'backup.json'), EJSON.stringify(backup, { relaxed: false }), { flag: 'wx' });
  const saved = read(folder, 'backup.json');
  for (const name of Object.keys(backup)) {
    if (saved[name].length !== backup[name].length) throw new Error('the backup did not read back correctly');
  }
  console.log(`backed up ${Object.keys(backup).map((n) => `${backup[n].length} ${n}`).join(', ')}`);

  for (const t of work) {
    const TournamentId = oid(t.id);
    const before = backup.tournaments.find((d) => String(d._id) === t.id);
    const oldCount = backup['tournament-entrants'].filter((e) => String(e.TournamentId) === t.id).length;
    const now = new Date();
    const $set = { SyncStatus: t.status, SyncErrorCount: 0, updatedAt: now, ...t.event };
    const update = { $set };
    if (t.status === 'synced') {
      $set.LastSyncedAt = now;
      // A count that came from the wrong results. Otherwise it is the wiki's, which is kept.
      if (!before.EntrantCount || before.EntrantCount === oldCount) $set.EntrantCount = t.rows['tournament-entrants'].length;
    } else {
      update.$unset = { LastSyncedAt: '', ...(t.event ? {} : { StartggId: '', StartggEventId: '', StartggSlug: '' }) };
    }
    const session = await mongoose.connection.startSession();
    try {
      await session.withTransaction(async () => {
        for (const name of RESULTS) {
          await collection(name).deleteMany({ TournamentId }, { session });
          const rows = (t.rows[name] || []).map((r) => ({ ...r, createdAt: now, updatedAt: now }));
          if (rows.length) await collection(name).insertMany(rows, { session });
        }
        await collection('tournaments').updateOne({ _id: TournamentId }, update, { session });
      });
    } finally {
      await session.endSession();
    }
    for (const name of RESULTS) {
      const count = await collection(name).countDocuments({ TournamentId });
      if (count !== (t.rows[name] || []).length) throw new Error(`${t.page}: ${count} ${name}, expected ${(t.rows[name] || []).length}`);
    }
    console.log(`fixed ${t.page}`);
  }
}

const MODES = { download, prepare, apply };
const [mode, folder] = process.argv.slice(2);
if (!MODES[mode] || !folder) {
  console.error('usage: node scripts/repair-wrong-results.js download|prepare|apply <folder>');
  process.exit(1);
}
(async () => {
  if (mode !== 'download') await db.connect();
  await MODES[mode](folder);
})().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
}).finally(() => mode !== 'download' && db.disconnect());
