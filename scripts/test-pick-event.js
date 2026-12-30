// Checks src/startgg/pick-event.js. The cases are real pages that had another
// tournament's results. No database or network.
const { pickEvent, teamSize } = require('../src/startgg/pick-event');

let failures = 0;
function check(got, want, message) {
  const ok = got === want;
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${message}${ok ? '' : ` (got ${got}, wanted ${want})`}`);
}

const T8 = { id: 49783, name: 'TEKKEN 8' };
const GGST = { id: 33945, name: 'Guilty Gear: Strive' };
const SF6 = { id: 43868, name: 'Street Fighter 6' };
const at = (day) => new Date(`${day}T18:00:00Z`).getTime() / 1000;
const page = (LiquipediaPageTitle, SourceGame, day, EntrantCount, end) => ({
  Name: LiquipediaPageTitle, LiquipediaPageTitle, SourceGame, EntrantCount,
  EventDate: new Date(`${day}T00:00:00Z`), EndDate: end ? new Date(`${end}T00:00:00Z`) : undefined,
});
const event = (id, name, videogame, day, numEntrants) => ({ id, name, videogame, startAt: at(day), numEntrants });
const picked = (...args) => { const r = pickEvent(...args); return r.event ? r.event.id : null; };

// Links left over from another page.
const dko3 = event(1107424, 'Double KO Tekken 8', T8, '2024-04-27', 96);
check(picked(page('Double K.O/4', 'Tekken 8', '2024-06-29', 121), [dko3], dko3, 49783), null, "last edition's link is not used");
check(picked(page('Double K.O/3', 'Tekken 8', '2024-04-27', 96), [dko3], dko3, 49783), 1107424, 'the right edition keeps its link');

const bhStrive = event(959542, 'Guilty Gear Strive', GGST, '2023-10-21', 80);
const bhSf6 = event(959531, 'Street Fighter 6', SF6, '2023-10-21', 94);
check(picked(page('The Big House/11/SF6', 'Street Fighter 6', '2023-10-21', 94), [bhSf6], bhStrive, 43868), 959531, "another game's link becomes the right game at the same tournament");

const old = event(400000, 'BlazBlue Cross Tag Battle Singles', { id: 1, name: 'BlazBlue: Cross Tag Battle' }, '2020-03-07', 11);
check(picked(page('Canada East Championships/2024/SF6', 'Street Fighter 6', '2024-03-16', 63), [], old, 43868), null, 'an old edition of another game is not used');

const east = event(755321, 'Guilty Gear Strive East Coast Ladder (PC)', GGST, '2022-07-28', 163);
const west = event(755322, 'Guilty Gear Strive West Coast Ladder (PC)', GGST, '2022-07-28', 109);
check(picked(page('CLG Run It Thursdays/4/West', 'Guilty Gear -STRIVE-', '2022-07-28', 109), [east, west], east, 33945), 755322, 'the player count tells two ladders apart');
check(picked(page('CLG Run It Thursdays/4/East', 'Guilty Gear -STRIVE-', '2022-07-28', 163), [east, west], east, 33945), 755321, 'and leaves the right one alone');

const ladder = event(746058, 'Guilty Gear Strive East Coast Ladder (PC)', GGST, '2022-07-14', 187);
const top8 = event(746061, 'Guilty Gear Strive East Coast Top 8', GGST, '2022-07-15', 8);
check(picked(page('CLG Run It Thursdays/2/East', 'Guilty Gear -STRIVE-', '2022-07-14', 187, '2022-07-15'), [ladder, top8], top8, 33945), 746061, 'a link to the final top 8 is not swapped for the ladder before it');

// Links to a tournament without saying which event.
const lcq = event(1049449, 'Red Bull Kumite 2024: Last Chance Qualifier', SF6, '2024-03-16', 256);
const playIn = event(1050205, 'Red Bull Kumite 2024: Play-In', SF6, '2024-03-16', 8);
const main = event(1049450, 'Red Bull Kumite 2024: Main Event', SF6, '2024-03-17', 16);
check(picked(page('Red Bull Kumite/2024/New York', 'Street Fighter 6', '2024-03-17', 16), [lcq, playIn, main]), 1049450, 'the main event is not its last chance qualifier');
check(picked(page('Red Bull Kumite/2024/New York/Last Chance Qualifier', 'Street Fighter 6', '2024-03-16', 256), [lcq, playIn, main]), 1049449, 'the qualifier page gets the qualifier');

const na = event(1164001, 'Granblue Fantasy Versus: Rising (NA)', { id: 48548, name: 'Granblue Fantasy Versus: Rising' }, '2024-10-12', 33);
const jp = event(1200027, 'Granblue Fantasy Versus: Rising (Japan)', na.videogame, '2024-11-09', 40);
check(picked(page('Vortex Gallery/2024/Online/GBVSR/Japan', 'Granblue Fantasy Versus: Rising', '2024-11-09', 40), [na, jp]), 1200027, 'the region on the right day is chosen');

const solo = event(1, 'Under Night In-Birth II', { id: 5, name: 'UNI2' }, '2024-02-24', 30);
const trios = event(1007482, 'UNI2 3v3', { id: 5, name: 'UNI2' }, '2024-02-24', 7);
check(picked(page('Winter Edition Montreal Airdashers/2024/UNI2/3v3', 'UNI2', '2024-02-24', 21), [solo, trios]), 1007482, 'a 3v3 page gets the 3v3 event');
check(picked(page('Winter Edition Montreal Airdashers/2024/UNI2', 'UNI2', '2024-02-24', 30), [trios, solo]), 1, 'a singles page gets the singles event');

// Links that look odd but are right.
const other = event(2, 'Dragonball FighterZ', { id: 9, name: 'Other' }, '2018-04-21', 50);
check(picked(page('Clutch/2018/DBFZ', 'Dragon Ball FighterZ', '2018-04-21', 50), [], other, 287), 2, 'an event filed under "Other" is kept when the players match');
const duos = event(81334, 'DBFZ 2v2 Teams', { id: 287, name: 'DRAGON BALL FighterZ' }, '2018-04-21', 7);
check(picked(page('Clutch/2018/DBFZ', 'Dragon Ball FighterZ', '2018-04-21', 50), [duos], other, 287), 2, 'even when there is another event under the right game');
const festi = event(1199921, 'Festi Game - Last Chance - Street Fighter 6', SF6, '2024-11-15', 71);
check(picked(page('Festigame/2024/SF6', 'Street Fighter 6', '2024-11-15', 71), [festi], festi, 43868), 1199921, 'a page about a last chance qualifier that does not say so keeps it when the players match');
const major = event(1561970, 'SEL Season 5 Major 1', SF6, '2026-02-28', 41);
const region = event(1598271, 'SEL Season 5 Regions #2', SF6, '2026-04-11', 24);
check(picked(page('Saudi eLeague/Season 5/Major/1/SF6', 'Street Fighter 6', '2026-02-28', 24), [major, region], major, 43868), 1561970, 'a matching player count weeks later does not replace a good link');
const lcqs = [1, 2, 3].map((n) => event(n + 10, `DRAGON BALL FighterZ - LCQ #${n}`, { id: 287, name: 'DRAGON BALL FighterZ' }, '2019-01-26', 197));
check(picked(page('World Tour Finals/2018-19/LCQ/3', 'Dragon Ball FighterZ', '2019-01-26', 197), lcqs), 13, 'numbered events with the same count are told apart by number');
const shifted = event(3, 'Street Fighter 6', SF6, '2025-07-26', 166);
check(picked(page('World Warrior/SA East/2', 'Street Fighter 6', '2025-08-09', 166), [shifted], shifted, 43868), 3, 'a wrong wiki date is forgiven when the players match');
check(picked(page('Weekly/42', 'Street Fighter 6', '2025-08-09', 166), [shifted], null, 43868, true), null, 'but not for a tournament found by name');
const week = event(4, 'Tekken 8', T8, '2024-08-06', 20);
check(picked(page('Long Event', 'Tekken 8', '2024-08-01', 300, '2024-08-05'), [week], week, 49783), 4, 'days are counted from the last day of the event');
check(picked({ Name: 'No date', SourceGame: 'Tekken 8' }, [week], week, 49783), 4, 'a page with no date keeps its link');

// Found by name: the player count has to be close too.
const byName = (doc, events, sameName) => picked(doc, events, null, null, true, sameName);
const inferno = event(20, 'SF6', SF6, '2023-07-09', 31);
const douyu = page('Douyu SF6 Invitational/1', 'Street Fighter 6', '2023-07-07', 64);
check(byName(douyu, [inferno]), null, 'half the players means another tournament');
check(picked(douyu, [inferno], inferno, 43868), 20, 'but a wiki link is still trusted');
check(pickEvent(douyu, [inferno], null, null, true).problem, 'it had 31 entrants, not 64', 'and the reason is given');
check(byName(page('RAGE/2024/SF6', 'Street Fighter 6', '2024-03-24', 16), [event(21, 'Double Elimination Bracket', SF6, '2024-03-23', 26)]), null, 'too many players is refused too');
check(byName(page('QOR GAMING Pre-EVO SHOWDOWN/2024', 'Tekken 8', '2024-07-14', 123), [event(22, 'Tekken 8', T8, '2024-07-14', 96)]), 22, 'some no-shows are fine');
check(byName(page('Small Weekly', 'Tekken 8', '2024-07-14', 8), [event(23, 'Tekken 8', T8, '2024-07-14', 5)]), 23, 'so are a few players at a small event');
const qualifier = event(24, 'Online Qualifier', T8, '2025-03-01', 88);
check(byName(page('Online Round/North America/1', 'Tekken 8', '2025-03-01', 54), [qualifier]), null, 'many no-shows are refused when the name is only similar');
check(byName(page('Online Round/North America/1', 'Tekken 8', '2025-03-01', 54), [qualifier], true), 24, 'and allowed when the name is nearly identical');
const favSingles = event(25, 'SF6 SINGLE OPEN TOURNAMENT', SF6, '2023-12-29', 285);
check(byName(page('FAV CUP/2023/3v3', 'Street Fighter 6', '2023-12-30', 18), [favSingles], true), null, 'a 3v3 page never gets the singles event');
check(byName(page('Ultimate Fighting Arena/2024/Teams Cup', 'Street Fighter 6', '2024-09-13', 40), [event(26, 'INTERNATIONAL TEAM CUP - SF6', SF6, '2024-09-13', 8)]), 26, 'a team event counts teams, not players');
check(byName(page('Some Major/2024', 'Tekken 8', '2024-07-14', 200), [event(27, 'Tekken 8 Top 16', T8, '2024-07-14', 16)]), 27, 'a final stage has fewer players');
check(byName(page('No Count', 'Tekken 8', '2024-07-14'), [event(28, 'Tekken 8', T8, '2024-07-14', 90)]), 28, 'a page with no player count is not held back');
check(byName(douyu, [inferno, event(29, 'SF6 Main', SF6, '2023-07-07', 60)]), 29, 'the event with the right count is chosen instead');

check(teamSize('SF6 2v2'), 2, '2v2 is a team of two');
check(teamSize('Tekken 8 1v1 Double Elimination'), 1, '1v1 is not a team');
check(teamSize('Evo 2024 vs 2023'), 1, 'years are not a team size');

if (failures) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll pick-event checks passed.');
