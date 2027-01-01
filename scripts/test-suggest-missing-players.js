const assert = require('assert');
const { suggestMissingPlayers, parseDescription, seconds } = require('../src/matching/suggest-missing-players');

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('ok', name); };
const T0 = Date.parse('2025-05-24T12:00:00Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();
const clip = (id, a, b, start, end, url = 'v') => ({ _id: id, VideoUrl: url, TournamentId: 't', ClipStart: start, ClipEnd: end, Team1Players: [{ Id: a }], Team2Players: [{ Id: b }] });
const players = new Map([['p1', 'iDom'], ['p2', 'Punk'], ['p3', 'Caba'], ['p4', 'Dual Kevin']]);
const E = (id, RawName, PlayerId = null) => ({ _id: id, RawName, PlayerId });
const S = (a, b, t) => ({ Entrant1Id: a, Entrant2Id: b, CompletedAt: at(t) });
const run = (o) => suggestMissingPlayers({ players, brackets: new Map(), details: {}, ...o });

test('times saved by a spreadsheet are read as minutes', () => {
  assert.equal(seconds('26:45:00', 9000), 1605); assert.equal(seconds('1:03:22', 9000), 3802); assert.equal(seconds('14:15'), 855);
  assert.equal(seconds('2:00:00', 9000), 7200);
});
test('description lines give names without team or character', () => {
  const d = parseDescription('Intro\n0:00 Intro\n1:08 PUR|iDom (Manon) vs. K-Brad (Cammy)\n9:00 Losers Final\n12:00 Winners Semifinal - Xiaohai VS mi2ha4\n13:00 - Winners Semifinal - ZJZ VS NYChrisG');
  assert.deepEqual(d.map((x) => x.names), [null, ['iDom', 'K-Brad'], null, ['Xiaohai', 'mi2ha4'], ['ZJZ', 'NYChrisG']]);
});
const text = { v: { description: '1:08 iDom (Manon) vs. K-Brad (Cammy)\n9:00 K-Brad (Cammy) vs. JAK (Juri)' } };
test('a missing player is named from the description', () => {
  const [r] = run({ videos: [clip(1, 'p1', 'x', '1:08', '8:00')], details: text }).rows;
  assert.equal(r.name, 'K-Brad'); assert.equal(r.evidence, 'description'); assert.equal(r.sure, true);
});
test('a line whose known player does not match is not trusted', () => {
  const { rows, check } = run({ videos: [clip(1, 'p2', 'x', '1:08', '8:00')], details: text });
  assert.equal(rows[0].sure, false); assert.equal(check.disagree.length, 1);
});
test('the same missing id is named in its other videos', () => {
  const { rows } = run({ videos: [clip(1, 'p1', 'x', '1:08', '8:00'), clip(2, 'x', 'p2', '5:00', '9:00', 'other')], details: text });
  assert.equal(rows[1].name, 'K-Brad'); assert.equal(rows[1].evidence, 'same-id');
});
test('an id with two different names is unsure', () => {
  const { rows } = run({ videos: [clip(1, 'p1', 'x', '1:08', '8:00'), clip(2, 'z', 'x', '9:00', '12:00')], details: text });
  assert.equal(rows[0].sure, false); assert.deepEqual(rows[0].others, ['K-Brad', 'JAK']);
});
const entrants = [E('a', 'iDom', 'p1'), E('b', 'Punk', 'p2'), E('c', 'Caba', 'p3'), E('d', 'Kevin', 'p4'), E('m', 'K-Brad'), E('o', 'JAK')];
const anchors = [clip(1, 'p1', 'p2', '0:00', '10:00'), clip(2, 'p2', 'p3', '10:00', '20:00'), clip(3, 'p3', 'p4', '20:00', '30:00')];
const anchorSets = [S('a', 'b', 630), S('b', 'c', 1230), S('c', 'd', 1830)];
const live = { v: { start: at(0), length: 9000 } };
const bracket = (sets) => new Map([['t', { entrants, sets: [...anchorSets, ...sets] }]]);
test('a missing player is found by the set that fits the time', () => {
  const r = run({ videos: [...anchors, clip(4, 'p1', 'x', '60:00', '70:00')], details: live, brackets: bracket([S('a', 'm', 4230), S('a', 'o', 9000)]) }).rows[0];
  assert.equal(r.name, 'K-Brad'); assert.equal(r.evidence, 'bracket'); assert.equal(r.sure, true); assert.equal(r.metInBracket, true);
});
test('two sets close in time are unsure', () => {
  const r = run({ videos: [...anchors, clip(4, 'p1', 'x', '60:00', '70:00')], details: live, brackets: bracket([S('a', 'm', 4230), S('a', 'o', 4330)]) }).rows[0];
  assert.equal(r.sure, false);
});
test('nothing is suggested when no set fits', () => {
  const r = run({ videos: [...anchors, clip(4, 'p1', 'x', '60:00', '70:00')], details: live, brackets: bracket([S('a', 'm', 20000)]) }).rows[0];
  assert.equal(r.name, null);
});
test('two missing players are not guessed from time alone', () => {
  const { rows } = run({ videos: [...anchors, clip(4, 'x', 'y', '60:00', '70:00')], details: live, brackets: bracket([S('m', 'o', 4230)]) });
  assert.deepEqual(rows.map((r) => r.name), [null, null]);
});
console.log(`${n} tests passed`);
