// Corrects set scores that were saved with digits from players' names or team
// tags ("tako956402 1" was read as 956402). A wrong score can look normal, so
// every start.gg set is read again rather than only the odd-looking ones.
//
//   node scripts/repair-set-scores.js download <folder>   # reads start.gg into the folder; run again to resume
//   node scripts/repair-set-scores.js compare <folder>    # shows what would change, saves nothing
//   node scripts/repair-set-scores.js apply <folder>      # backs up the old scores to the folder, then saves
//
// Only scores are changed. Winners, players and rounds are left alone.
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const db = require('../src/db/connection');
const { mongoose } = db;
const { gql } = require('../src/startgg/client');
const { parseDisplayScore } = require('../src/startgg/parse-score');

// start.gg returns at most 1000 objects a request: a set, 2 slots, 2 entrants.
const SETS_PER_REQUEST = 185;
const EVENTS_PER_REQUEST = 12;
const MAX_LISTED = 10000; // start.gg refuses to list past this
const POOLS_PER_BATCH = 40;
const NODES = 'pageInfo { total } nodes { id displayScore slots { entrant { id name } } }';

const [mode, folder] = process.argv.slice(2);
const file = (name) => path.join(folder, name);

async function* lines(name) {
  if (!fs.existsSync(file(name))) return;
  for await (const line of readline.createInterface({ input: fs.createReadStream(file(name)), crlfDelay: Infinity })) {
    try { yield JSON.parse(line); } catch (err) { /* last line cut off by an interrupted run */ }
  }
}

const compact = (nodes) => nodes
  .filter((n) => Number.isFinite(Number(n.id)))
  .map((n) => {
    const slots = [0, 1].map((i) => (n.slots && n.slots[i] && n.slots[i].entrant) || {});
    const score = parseDisplayScore(n.displayScore, slots[0].name, slots[1].name);
    // [set, entrant 1, entrant 2, score 1, score 2, start.gg's text if no score was read]
    return [Number(n.id), Number(slots[0].id) || null, Number(slots[1].id) || null, score[0], score[1],
      score[0] == null ? n.displayScore : undefined];
  });

async function readPages(eventId, filters, from = 1) {
  const nodes = [];
  let total = Infinity;
  for (let page = from; (page - 1) * SETS_PER_REQUEST < total; page += 1) {
    const data = await gql(
      `query($e: ID!, $p: Int!, $f: SetFilters) { event(id: $e) { sets(page: $p, perPage: ${SETS_PER_REQUEST}, sortType: STANDARD, filters: $f) { ${NODES} } } }`,
      { e: eventId, p: page, f: filters || null }
    );
    if (!data.event) return null;
    total = data.event.sets.pageInfo.total;
    if (!filters && total > MAX_LISTED - SETS_PER_REQUEST) return readPools(eventId);
    if (!data.event.sets.nodes || data.event.sets.nodes.length === 0) break;
    nodes.push(...data.event.sets.nodes);
  }
  return nodes;
}

async function readPools(eventId) {
  const data = await gql('query($e: ID!) { event(id: $e) { phaseGroups { id } } }', { e: eventId });
  const pools = data.event.phaseGroups.map((g) => g.id);
  const nodes = [];
  for (let i = 0; i < pools.length; i += POOLS_PER_BATCH) {
    nodes.push(...await readPages(eventId, { phaseGroupIds: pools.slice(i, i + POOLS_PER_BATCH) }));
  }
  return nodes;
}

// Several small events in one request.
async function readSmall(events) {
  const parts = events.map((e, i) => `e${i}: event(id: ${Number(e.eventId)}) { sets(page: 1, perPage: ${e.size}, sortType: STANDARD) { ${NODES} } }`);
  const data = await gql(`query { ${parts.join('\n')} }`);
  return events.map((e, i) => {
    const event = data[`e${i}`];
    if (!event) return null;
    const nodes = event.sets.nodes || [];
    return event.sets.pageInfo.total > nodes.length ? 'more' : nodes;
  });
}

async function download() {
  fs.mkdirSync(folder, { recursive: true });
  const conn = mongoose.connection.db;
  const counts = new Map((await conn.collection('tournament-sets').aggregate([
    { $match: { StartggSetId: { $ne: null } } }, { $group: { _id: '$TournamentId', n: { $sum: 1 } } },
  ]).toArray()).map((r) => [String(r._id), r.n]));
  const tournaments = await conn.collection('tournaments')
    .find({ StartggEventId: { $ne: null } }).project({ StartggEventId: 1 }).toArray();
  const sizes = new Map();
  tournaments.forEach((t) => {
    const n = counts.get(String(t._id));
    if (n) sizes.set(t.StartggEventId, Math.max(n, sizes.get(t.StartggEventId) || 0));
  });
  for await (const row of lines('downloaded.jsonl')) sizes.delete(row.eventId);

  const out = fs.createWriteStream(file('downloaded.jsonl'), { flags: 'a' });
  out.write('\n'); // ends a line cut off by an interrupted run
  const save = (eventId, nodes) => out.write(`${JSON.stringify({ eventId, sets: nodes ? compact(nodes) : null })}\n`);

  const todo = Array.from(sizes, ([eventId, n]) => ({ eventId, size: n + 3 })).sort((a, b) => a.size - b.size);
  const batches = [];
  let batch = [];
  let used = 0;
  for (const e of todo) {
    if (batch.length && (used + e.size > SETS_PER_REQUEST || batch.length >= EVENTS_PER_REQUEST)) {
      batches.push(batch);
      batch = [];
      used = 0;
    }
    batch.push(e);
    used += e.size;
  }
  if (batch.length) batches.push(batch);
  console.log(`${todo.length} events to read in ${batches.length} groups`);

  let done = 0;
  let failed = 0;
  let reported = Date.now();
  for (const group of batches) {
    let results = group.map(() => 'more');
    if (group.length > 1) {
      try { results = await readSmall(group); } catch (err) { console.warn(`group failed, reading one by one: ${err.message}`); }
    }
    for (let i = 0; i < group.length; i += 1) {
      try {
        save(group[i].eventId, results[i] === 'more' ? await readPages(group[i].eventId) : results[i]);
      } catch (err) {
        failed += 1;
        console.warn(`event ${group[i].eventId}: ${err.message}`);
      }
      done += 1;
    }
    if (Date.now() - reported > 120000) {
      console.log(`${done} of ${todo.length}`);
      reported = Date.now();
    }
  }
  await new Promise((resolve) => out.end(resolve));
  console.log(`read ${done - failed} events, ${failed} failed${failed ? ' (run again to retry them)' : ''}`);
}

// Returns the saved sets whose score differs from start.gg's.
async function findChanges() {
  const conn = mongoose.connection.db;
  const fresh = new Map();
  let events = 0;
  let gone = 0;
  for await (const row of lines('downloaded.jsonl')) {
    events += 1;
    if (!row.sets) { gone += 1; continue; }
    row.sets.forEach((s) => fresh.set(s[0], s));
  }
  const entrants = new Map();
  for await (const e of conn.collection('tournament-entrants').find({ StartggEntrantId: { $ne: null } })
    .project({ StartggEntrantId: 1 }).batchSize(5000)) entrants.set(String(e._id), e.StartggEntrantId);

  const stats = { events, eventsGone: gone, saved: 0, correct: 0, notDownloaded: 0, otherPlayers: 0, corrected: 0, cleared: 0, filledIn: 0 };
  const changes = [];
  const tournaments = new Set();
  for await (const s of conn.collection('tournament-sets').find({ StartggSetId: { $ne: null } })
    .project({ TournamentId: 1, StartggSetId: 1, Entrant1Id: 1, Entrant2Id: 1, Entrant1Score: 1, Entrant2Score: 1, WinnerEntrantId: 1 }).batchSize(5000)) {
    stats.saved += 1;
    const now = fresh.get(s.StartggSetId);
    if (!now) { stats.notDownloaded += 1; continue; }
    const [, a, b, score1, score2] = now;
    const saved = [s.Entrant1Id, s.Entrant2Id].map((id) => (id ? entrants.get(String(id)) || null : null));
    // The players may be saved in the other order, or have changed since.
    let next;
    if (saved[0] === a && saved[1] === b) next = [score1, score2];
    else if (saved[0] === b && saved[1] === a) next = [score2, score1];
    else { stats.otherPlayers += 1; continue; }

    const old = [s.Entrant1Score ?? null, s.Entrant2Score ?? null];
    if (old[0] === next[0] && old[1] === next[1]) { stats.correct += 1; continue; }
    if (next[0] == null) stats.cleared += 1;
    else if (old[0] == null) stats.filledIn += 1;
    else stats.corrected += 1;
    tournaments.add(String(s.TournamentId));
    const winner = String(s.WinnerEntrantId) === String(s.Entrant1Id) ? 0 : 1;
    changes.push({ id: String(s._id), old, next, text: now[5], fits: next[0] == null || !s.WinnerEntrantId || next[winner] > next[1 - winner] });
  }
  stats.tournaments = tournaments.size;
  stats.winnerDoesNotFit = changes.filter((c) => !c.fits).length;
  return { stats, changes };
}

async function apply(changes) {
  const backup = file(`old-scores-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
  fs.writeFileSync(backup, changes.map((c) => JSON.stringify({ id: c.id, old: c.old, next: c.next })).join('\n'), { flag: 'wx' });
  if (fs.readFileSync(backup, 'utf8').split('\n').length !== changes.length) throw new Error('backup did not read back correctly');
  console.log(`backed up ${changes.length} old scores to ${backup}`);

  const sets = mongoose.connection.db.collection('tournament-sets');
  const id = (value) => new mongoose.Types.ObjectId(value);
  let saved = 0;
  for (let i = 0; i < changes.length; i += 1000) {
    const result = await sets.bulkWrite(changes.slice(i, i + 1000).map((c) => ({
      updateOne: {
        // Only if the score is still the one that was compared.
        filter: { _id: id(c.id), Entrant1Score: c.old[0], Entrant2Score: c.old[1] },
        update: { $set: { Entrant1Score: c.next[0], Entrant2Score: c.next[1], updatedAt: new Date() } },
      },
    })), { ordered: false });
    saved += result.modifiedCount;
  }
  console.log(`saved ${saved} of ${changes.length} scores`);
}

async function main() {
  if (!['download', 'compare', 'apply'].includes(mode) || !folder) throw new Error('usage: repair-set-scores.js download|compare|apply <folder>');
  await db.connect();
  if (mode === 'download') return download();
  const { stats, changes } = await findChanges();
  console.log(stats);
  for (let i = 0; i < 12 && changes.length; i += 1) {
    const c = changes[Math.floor((i * changes.length) / 12)];
    console.log(`  ${c.old.join('-')} -> ${c.next[0] == null ? `none (${c.text})` : c.next.join('-')}`);
  }
  if (mode === 'apply') await apply(changes);
  return null;
}

main()
  .catch((err) => { console.error(err.message); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
