// Offline checks for when a start.gg event counts as finished.
//   node scripts/test-completion.js
const { isEventFinal, GRACE_DAYS } = require('../src/startgg/completion');

let failures = 0;
function check(cond, msg) {
  if (!cond) failures += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'} ${msg}`);
}

const now = new Date('2026-12-28T00:00:00Z');
const daysAgo = (n) => new Date(now.getTime() - n * 86400000);

check(isEventFinal({ state: 'COMPLETED', endDate: daysAgo(1), now }), 'completed event is final');
check(isEventFinal({ state: 'COMPLETED', endDate: null, now }), 'completed event without a date is final');
check(!isEventFinal({ state: 'CREATED', endDate: daysAgo(-30), now }), 'future event is not final');
check(!isEventFinal({ state: 'ACTIVE', endDate: daysAgo(0), now }), 'event in progress is not final');
check(!isEventFinal({ state: 'ACTIVE', endDate: daysAgo(GRACE_DAYS - 1), now }), 'unclosed event inside the grace period is not final');
check(isEventFinal({ state: 'ACTIVE', endDate: daysAgo(GRACE_DAYS + 1), now }), 'event never closed on start.gg is accepted after the grace period');
check(!isEventFinal({ state: 'ACTIVE', endDate: null, now }), 'unfinished event without a date is not final');

if (failures) { console.error(`${failures} check(s) failed.`); process.exit(1); }
console.log('All completion checks passed.');
