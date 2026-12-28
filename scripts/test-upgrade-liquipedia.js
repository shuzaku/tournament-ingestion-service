// Offline checks for matching a Liquipedia tournament to its start.gg event.
//   node scripts/test-upgrade-liquipedia.js
const { parseRef, nameKey, compareEvents, countRealSets, findSamePerson } = require('../src/startgg/upgrade-liquipedia');

let failures = 0;
function check(cond, msg) {
  if (!cond) failures += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'} ${msg}`);
}
const ref = (s) => JSON.stringify(parseRef(s));
check(ref('tournament/evo-2026/event/sf6') === ref('evo-2026/event/sf6'), 'prefix is optional');
check(parseRef('https://www.start.gg/tournament/evo-2026/details').slug === 'tournament/evo-2026', 'full link');
check(parseRef('evo-2026/details').eventSlug === null, 'details page names no event');
check(parseRef('') === null, 'empty link');
check(nameKey('TSM | Punk') === nameKey('punk'), 'sponsor is ignored');
check(nameKey('8BITDO丨Vxbao') === nameKey('Vxbao'), 'Chinese team separator is ignored');
check(nameKey('ときど') === 'ときど', 'Japanese names are kept');

const base = {
  liquipediaNames: ['Punk', 'Tokido', 'MenaRD', 'Kakeru'], liquipediaChampions: ['Punk'], liquipediaSetCount: 5,
  finishers: [{ placement: 1, name: 'FLY | Punk' }, { placement: 2, name: 'Tokido' }, { placement: 3, name: 'MenaRD' }, { placement: 4, name: 'Kakeru' }, { placement: 5, name: 'Local' }],
  setCount: 40,
};
check(compareEvents(base).ok, 'same event is accepted');
check(!compareEvents({ ...base, liquipediaChampions: ['Tokido'] }).ok, 'different winner is refused');
check(!compareEvents({ ...base, setCount: 3 }).ok, 'fewer matches on start.gg is refused');
check(!compareEvents({ ...base, liquipediaNames: ['Punk', 'A1', 'B2', 'C3'] }).ok, 'other people is refused');
check(!compareEvents({ ...base, liquipediaNames: [] }).ok, 'nothing to compare is refused');
check(!compareEvents({ ...base, finishers: [] }).ok, 'no start.gg placements is refused');

const fresh = [{ RawName: 'GTW-XiaoCai', FinalPlacement: 17 }, { RawName: 'Tiger', FinalPlacement: 3 }, { RawName: 'X | tiger', FinalPlacement: 9 }];
check(findSamePerson({ RawName: 'XiaoCai', FinalPlacement: 17 }, fresh) === fresh[0], 'team prefix without separator is found by placement');
check(findSamePerson({ RawName: 'XiaoCai', FinalPlacement: 25 }, fresh) === null, 'other placement is not the same person');
check(findSamePerson({ RawName: 'Tiger', FinalPlacement: 3 }, fresh) === null, 'two people with one tag: no guess');

const people = [{ _id: 1, RawName: 'Punk' }, { _id: 2, RawName: 'Tokido' }, { _id: 3, RawName: 'BYE' }];
check(countRealSets([{ Entrant1Id: 1, Entrant2Id: 2 }, { Entrant1Id: 1, Entrant2Id: 3 }, { Entrant1Id: 2, Entrant2Id: null }], people) === 1, 'byes are not counted as matches');

if (failures) { console.error(`${failures} check(s) failed.`); process.exit(1); }
console.log('All upgrade checks passed.');
