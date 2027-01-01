// Saves and undoes the plan from plan-restored-players.js. `col(name)` returns a
// collection; `options` carries the transaction, so a save is all or nothing.
const SIDES = ['Team1Players', 'Team2Players'];

const slugOf = (name, number) => `${name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'player'}-${number}`;

// What will be written. rows: [{ matchId, side, missingId }]
function buildChanges(plan, rows, { now = new Date(), number = () => Math.floor(1000 + Math.random() * 9000), slugs = new Set() } = {}) {
  const slug = (name) => { let s; do s = slugOf(name, number()); while (slugs.has(s)); slugs.add(s); return s; };
  const target = new Map();
  const created = plan.create.map((g) => {
    g.ids.forEach((id) => target.set(id, g.ids[0]));
    return { _id: g.ids[0], Name: g.name, Slug: slug(g.name), MatchupAppearance: g.videos.length, GamesPlayed: [], AccountId: null, createdAt: now, updatedAt: now, __v: 0 };
  });
  const joined = plan.join.map((g) => { g.ids.forEach((id) => target.set(id, g.page.id)); return { page: g.page.id, name: g.page.name, count: g.videos.length }; });
  const videos = rows.filter((r) => target.has(r.missingId) && target.get(r.missingId) !== r.missingId)
    .map((r) => ({ matchId: r.matchId, side: SIDES[r.side], from: r.missingId, to: target.get(r.missingId) }));
  return { created, joined, videos };
}

const repoint = (videos, oid, from, to) => videos.map((v) => ({
  updateOne: { filter: { _id: oid(v.matchId), [`${v.side}.0.Id`]: oid(v[from]) }, update: { $set: { [`${v.side}.0.Id`]: oid(v[to]) } } },
}));
const counts = (joined, oid, sign) => joined.map((j) => ({ updateOne: { filter: { _id: oid(j.page) }, update: { $inc: { MatchupAppearance: sign * j.count } } } }));
const expect = (what, got, wanted) => { if (got !== wanted) throw new Error(`${what}: expected ${wanted}, found ${got}. Something changed, so nothing was saved.`); };

async function applyChanges(changes, { col, oid, options = {} }) {
  const { created, joined, videos } = changes;
  const ids = created.map((p) => oid(p._id));
  expect('pages that already exist', await col('players').countDocuments({ _id: { $in: ids } }, options), 0);
  if (created.length) await col('players').insertMany(created.map((p) => ({ ...p, _id: oid(p._id) })), options);
  if (videos.length) expect('videos', (await col('tournament-matches').bulkWrite(repoint(videos, oid, 'from', 'to'), options)).matchedCount, videos.length);
  if (joined.length) expect('pages to join', (await col('players').bulkWrite(counts(joined, oid, 1), options)).matchedCount, joined.length);
}

// Puts the videos back and removes the pages, except pages that have gained
// results or other matches since.
async function undoChanges(changes, { col, oid, options = {} }) {
  const { created, joined, videos } = changes;
  const back = videos.length ? (await col('tournament-matches').bulkWrite(repoint(videos, oid, 'to', 'from'), options)).matchedCount : 0;
  if (joined.length) await col('players').bulkWrite(counts(joined, oid, -1), options);
  const ids = created.map((p) => oid(p._id));
  const used = new Set((await Promise.resolve(col('tournament-entrants').distinct('PlayerId', { PlayerId: { $in: ids } }, options))).map(String));
  for (const side of SIDES) (await col('matches').distinct(`${side}.Id`, { [`${side}.Id`]: { $in: ids } }, options)).forEach((id) => used.add(String(id)));
  const remove = ids.filter((id) => !used.has(String(id)));
  const removed = remove.length ? (await col('players').deleteMany({ _id: { $in: remove } }, options)).deletedCount : 0;
  return { back, removed, kept: created.filter((p) => used.has(String(p._id))).map((p) => p.Name) };
}

module.exports = { buildChanges, applyChanges, undoChanges };
