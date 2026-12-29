// Run: node scripts/test-existing-tournament.js
const assert = require('assert');
const { findExisting } = require('../src/liquipedia/existing-tournament');

const doc = (_id, Name, LiquipediaPageTitle, date, LiquipediaStartggRef) =>
  ({ _id, Name, LiquipediaPageTitle, EventDate: date && new Date(date), LiquipediaStartggRef });
const page = (Name, LiquipediaPageTitle, date, ref) => doc(undefined, Name, LiquipediaPageTitle, date, ref);
const run = (p, { saved = [], unlinked = [], moved = {}, missing = [] }) => {
  const hit = findExisting(p, { saved, unlinked, moved: new Map(Object.entries(moved)), missing: new Set(missing) });
  return hit && hit.doc._id;
};

// Renamed page
const fest = doc('a', 'Fighter Fest Season 4', 'Fighter Fest/Season 4/GGST', '2022-07-17');
const festMove = { 'Fighter Fest/Season 4/GGST': 'Fighter Fest/4/GGST' };
assert.equal(run(page('Fighter Fest Season 4', 'Fighter Fest/4/GGST', '2022-07-17'), { saved: [fest], moved: festMove }), 'a');
assert.equal(run(page('Fighter Fest 4', 'Fighter Fest/4/GGST', '2022-08-01'), { saved: [fest], moved: festMove }), 'a', 'postponed too');
assert.equal(run(page('Fighter Fest', 'Fighter Fest/4/GGST', '2023-07-17'), { saved: [fest], moved: festMove }), null, "next year's event is new");
assert.equal(run(page('Other', 'Other/1', '2022-07-17'), { saved: [fest], moved: festMove }), null);
assert.equal(run(page('X', 'New', '2022-01-02'), {
  saved: [doc('2', 'X', 'Old B', '2022-01-02'), doc('1', 'X', 'Old A', '2022-01-02')], moved: { 'Old A': 'New', 'Old B': 'New' },
}), '1', 'already doubled: use the oldest, never add a third');

// Same title in other capitals
const cotw = doc('c', 'Galaxian #40', 'Galaxian/40/COTW', '2027-01-23');
assert.equal(run(page('Galaxian #40', 'Galaxian/40/CotW', '2027-01-23'), { saved: [cotw] }), 'c');

// Moved without a redirect
const gone = doc('g', 'Galaxian Espot #40', 'Galaxian Espot/40/T8', '2027-01-23', 'tournament/g-40/event/t8');
const moved = page('Galaxian #40', 'Galaxian/40/T8', '2027-01-23', 'https://www.start.gg/tournament/g-40/event/t8/');
assert.equal(run(moved, { saved: [gone], missing: ['Galaxian Espot/40/T8'] }), 'g');
assert.equal(run(moved, { saved: [gone] }), null, 'the old page still exists, so this is another event');
assert.equal(run(page('Week 5', 'Week/5', '2021-08-19', 'tournament/g-40/event/t8'), { saved: [gone], missing: ['Galaxian Espot/40/T8'] }), null, 'other date');

// ... and its start.gg link corrected at the same time
const tokon = doc('t', 'Galaxian Explosion Espot Bi-Monthly #40', 'Galaxian Explosion Espot Bi-Monthly/40/Tokon', '2027-01-23', 'tournament/g-40/event/cotw');
const tokonGone = { saved: [tokon], missing: ['Galaxian Explosion Espot Bi-Monthly/40/Tokon'] };
assert.equal(run(page('G', 'Galaxian Explosion/Bi-Monthly/40/Tokon', '2027-01-23', 'tournament/g-40/event/tokon'), tokonGone), 't');
assert.equal(run(page('G', 'Galaxian Explosion/Bi-Monthly/41/Tokon', '2027-01-23'), tokonGone), null, 'other number');
assert.equal(run(page('E', 'Evolution Championship Series/40/Tokon', '2027-01-23'), tokonGone), null, 'other series');

// Made on the site without a wiki page
const clips = doc('f', 'TNS Flow State #7', undefined, '2026-12-06');
assert.equal(run(page('TNS: Flow State 7', 'TNS/Flow State/7', '2026-12-06'), { unlinked: [clips] }), 'f');
assert.equal(run(page('TNS Flow State #8', 'TNS/Flow State/8', '2026-12-06'), { unlinked: [clips] }), null);
assert.equal(run(page('TNS Flow State #7', 'TNS/Flow State/7', '2027-12-06'), { unlinked: [clips] }), null);
assert.equal(run(page('TNS Flow State #7', 'TNS/Flow State/7', null), { unlinked: [clips] }), null, 'no date, no guess');
assert.equal(run(page('TNS Flow State #7', 'TNS/Flow State/7', '2026-12-06'), { unlinked: [clips, { ...clips, _id: 'f2' }] }), null, 'two to choose from');

// Singles and teams share a name and a day but are different events
assert.equal(run(page('Roundhouse 2025', 'Roundhouse/2025/T8/2v2', '2025-09-27'), { saved: [doc('r', 'Roundhouse 2025', 'Roundhouse/2025/T8', '2025-09-27')] }), null);

console.log('ok');
