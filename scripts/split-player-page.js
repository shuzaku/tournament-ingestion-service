// Splits a player page shared by two people who use the same name. Some
// accounts stay, some move to a new page, and the rest come off the page. Name
// the ones you aren't sure about with --leave to keep them as they are.
//
//   node scripts/split-player-page.js --page <player id> --name "Zero (MX)" \
//     --keep 111,222 --move 333 [--leave 444] [--videos <tournament-match id>,…]
//
// Lists the changes only. Add --apply to save them.
//   node scripts/split-player-page.js --undo <logs/split-….json>
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const db = require('../src/db/connection');
const { planSplit } = require('../src/matching/split-page');

const { ObjectId } = db.mongoose.Types;

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? null : process.argv[i + 1]; };
const list = (name) => (arg(name) || '').split(',').filter(Boolean);
const col = (name) => db.mongoose.connection.db.collection(name);
const oid = (id) => (id ? new ObjectId(String(id)) : null);
const ids = (o) => ({ ...o, PlayerId: oid(o.PlayerId), NotPlayerId: oid(o.NotPlayerId) });
const SIDES = ['Team1Players', 'Team2Players'];

// Skips anything that someone has changed since.
async function save(rows, from, to) {
  const entrants = await col('tournament-entrants').bulkWrite(rows.map((r) => ({
    updateOne: { filter: { _id: oid(r.entrantId), PlayerId: oid(r[from].PlayerId) }, update: { $set: ids(r[to]) } },
  })));
  const moved = rows.filter((r) => String(r[from].PlayerId) !== String(r[to].PlayerId));
  if (moved.length) {
    await col('tournament-standings').bulkWrite(moved.map((r) => ({
      updateMany: { filter: { EntrantId: oid(r.entrantId), PlayerId: oid(r[from].PlayerId) }, update: { $set: { PlayerId: oid(r[to].PlayerId) } } },
    })));
  }
  return entrants.matchedCount;
}

async function moveVideos(videoIds, from, to) {
  for (const side of SIDES) {
    await col('tournament-matches').updateMany(
      { _id: { $in: videoIds.map(oid) }, [`${side}.Id`]: oid(from) },
      { $set: { [`${side}.$[p].Id`]: oid(to) } },
      { arrayFilters: [{ 'p.Id': oid(from) }] },
    );
  }
}

async function undo(file) {
  const log = JSON.parse(fs.readFileSync(file, 'utf8'));
  await moveVideos(log.videos, log.newPage._id, log.page);
  console.log(`put back ${await save(log.rows, 'after', 'before')} result(s) and ${log.videos.length} video(s)`);
  await col('players').updateOne({ _id: oid(log.page) }, { $inc: { MatchupAppearance: log.videos.length } });
  const id = oid(log.newPage._id);
  const used = await Promise.all([
    col('tournament-entrants').countDocuments({ PlayerId: id }),
    ...['tournament-matches', 'matches'].map((n) => col(n).countDocuments({ $or: SIDES.map((s) => ({ [`${s}.Id`]: id })) })),
  ]);
  if (used.some(Boolean)) console.log(`kept ${log.newPage.Name}: something new is linked to it`);
  else console.log(`removed ${(await col('players').deleteOne({ _id: id })).deletedCount} page: ${log.newPage.Name}`);
}

async function main() {
  await db.connect();
  if (arg('undo')) { await undo(arg('undo')); return; }

  const page = await col('players').findOne({ _id: oid(arg('page')) });
  const name = arg('name');
  if (!page || !name) throw new Error('--page and --name are needed');
  if (await col('players').countDocuments({ Name: name })) throw new Error(`there is already a page called ${name}`);
  const entrants = await col('tournament-entrants').find({ PlayerId: page._id }).toArray();
  const plan = planSplit(page, entrants, { keep: list('keep').map(Number), move: list('move').map(Number), leave: list('leave').map(Number) });
  const videos = await col('tournament-matches').find({ _id: { $in: list('videos').map(oid) }, $or: SIDES.map((s) => ({ [`${s}.Id`]: page._id })) }).toArray();
  if (videos.length !== list('videos').length) throw new Error('some of those videos are not on this page');

  const count = (rows) => `${rows.length} result(s), account(s) ${[...new Set(rows.map((r) => r.account))].join(', ') || 'none'}`;
  console.log(`Page: ${page.Name} (${page.Slug})`);
  console.log(`  stay: ${count(plan.keep)}`);
  console.log(`  move to a new page, ${name}: ${count(plan.move)}, and ${videos.length} video(s)`);
  console.log(`  come off the page: ${count(plan.off)}`);
  if (plan.left.length) console.log(`  left as they are: ${count(plan.left)}`);
  console.log(`  left alone, no start.gg account: ${plan.noAccount.length} result(s)`);
  if (!process.argv.includes('--apply')) {
    console.log('\nNothing was changed. Add --apply to save.');
    return;
  }

  const now = new Date();
  const slug = `${name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;
  const newPage = { _id: new ObjectId(), Name: name, Slug: slug, MatchupAppearance: videos.length, GamesPlayed: [], AccountId: null, createdAt: now, updatedAt: now, __v: 0 };
  const rows = [...plan.keep, ...plan.move, ...plan.off].map((r) => ({
    ...r, after: { ...r.after, PlayerId: r.after.PlayerId === 'NEW' ? newPage._id : r.after.PlayerId },
  }));
  const log = { page: page._id, newPage, rows, videos: videos.map((v) => v._id) };
  const file = path.join(__dirname, '..', 'logs', `split-${slug}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(log, null, 2));
  await col('players').insertOne(newPage);
  const saved = await save(rows, 'before', 'after');
  await moveVideos(log.videos, page._id, newPage._id);
  await col('players').updateOne({ _id: page._id }, { $inc: { MatchupAppearance: -videos.length } });
  console.log(`\nSaved ${saved} result(s). New page: /player/${slug}. To undo: --undo ${file}`);
}

main()
  .catch((err) => { console.error(err.message); process.exitCode = 1; })
  .finally(() => db.disconnect());
