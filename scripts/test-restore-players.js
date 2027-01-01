const assert = require('assert');
const { buildChanges, applyChanges, undoChanges } = require('../src/matching/restore-players');

// A stand-in for the few collection calls that saving and undoing make.
function fakeDb(data) {
  const at = (d, p) => p.split('.').reduce((o, k) => (Array.isArray(o) && !/^\d+$/.test(k) ? o.map((x) => x[k]) : o == null ? o : o[k]), d);
  const ok = (d, f) => Object.entries(f).every(([k, v]) => [].concat(at(d, k)).some((x) => (v && v.$in ? v.$in.includes(x) : x === v)));
  const put = (d, p, v) => { const ks = p.split('.'); const last = ks.pop(); ks.reduce((o, k) => o[k], d)[last] = v; };
  const col = (n) => ({
    countDocuments: async (f) => data[n].filter((d) => ok(d, f)).length,
    insertMany: async (docs) => { data[n].push(...docs); },
    deleteMany: async (f) => { const before = data[n].length; data[n] = data[n].filter((d) => !ok(d, f)); return { deletedCount: before - data[n].length }; },
    distinct: async (k, f) => [...new Set(data[n].filter((d) => ok(d, f)).flatMap((d) => at(d, k)))],
    bulkWrite: async (ops) => {
      let matchedCount = 0;
      for (const { updateOne: { filter, update } } of ops) {
        const d = data[n].find((x) => ok(x, filter));
        if (!d) continue;
        matchedCount++;
        Object.entries(update.$set || {}).forEach(([k, v]) => put(d, k, v));
        Object.entries(update.$inc || {}).forEach(([k, v]) => put(d, k, (at(d, k) || 0) + v));
      }
      return { matchedCount };
    },
  });
  return { col, oid: (x) => x };
}
const start = () => ({
  players: [{ _id: 'p', Name: 'jr', MatchupAppearance: 2 }],
  'tournament-matches': [
    { _id: 'm1', Team1Players: [{ Id: 'a1', Slot: 1 }], Team2Players: [{ Id: 'j1', Slot: 2 }] },
    { _id: 'm2', Team1Players: [{ Id: 'p' }], Team2Players: [{ Id: 'a2' }] },
  ],
  'tournament-entrants': [], matches: [],
});
const plan = { create: [{ name: 'Farzeen', ids: ['a1', 'a2'], videos: ['m1', 'm2'] }], join: [{ name: 'JR.', ids: ['j1'], videos: ['m1'], page: { id: 'p', name: 'jr' } }] };
const rows = [{ matchId: 'm1', side: 0, missingId: 'a1' }, { matchId: 'm1', side: 1, missingId: 'j1' }, { matchId: 'm2', side: 1, missingId: 'a2' }, { matchId: 'm9', side: 0, missingId: 'held' }];
const copy = (x) => JSON.parse(JSON.stringify(x));

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log('ok', name); };
(async () => {
  await test('the page keeps the old id and only the other ids are edited', () => {
    const c = buildChanges(plan, rows);
    assert.equal(c.created[0]._id, 'a1'); assert.match(c.created[0].Slug, /^farzeen-\d{4}$/);
    assert.deepEqual(c.videos.map((v) => [v.matchId, v.from, v.to]), [['m1', 'j1', 'p'], ['m2', 'a2', 'a1']]);
  });
  await test('a used address is not given twice', () => {
    const numbers = [1111, 2222];
    assert.equal(buildChanges(plan, rows, { number: () => numbers.shift(), slugs: new Set(['farzeen-1111']) }).created[0].Slug, 'farzeen-2222');
  });
  await test('saving, then undoing, leaves everything as it was', async () => {
    const data = start(); const ctx = fakeDb(data); const c = copy(buildChanges(plan, rows));
    await applyChanges(c, ctx);
    assert.deepEqual(data.players.map((p) => [p._id, p.MatchupAppearance]), [['p', 3], ['a1', 2]]);
    assert.equal(data['tournament-matches'][0].Team2Players[0].Id, 'p'); assert.equal(data['tournament-matches'][0].Team2Players[0].Slot, 2);
    assert.equal(data['tournament-matches'][1].Team2Players[0].Id, 'a1');
    const r = await undoChanges(c, ctx);
    assert.deepEqual([r.back, r.removed, r.kept], [2, 1, []]); assert.deepEqual(data, start());
  });
  await test('undo keeps a page that has gained results', async () => {
    const data = start(); const ctx = fakeDb(data); const c = copy(buildChanges(plan, rows));
    await applyChanges(c, ctx); data['tournament-entrants'].push({ PlayerId: 'a1' });
    const r = await undoChanges(c, ctx);
    assert.deepEqual(r.kept, ['Farzeen']); assert.equal(data.players.length, 2);
  });
  await test('saving stops when a video or page has changed', async () => {
    const moved = start(); moved['tournament-matches'][1].Team2Players[0].Id = 'zz';
    await assert.rejects(applyChanges(buildChanges(plan, rows), fakeDb(moved)), /videos: expected 2, found 1/);
    const taken = start(); taken.players.push({ _id: 'a1' });
    await assert.rejects(applyChanges(buildChanges(plan, rows), fakeDb(taken)), /already exist/);
  });
  console.log(`${n} tests passed`);
})().catch((e) => { console.error(e); process.exit(1); });
