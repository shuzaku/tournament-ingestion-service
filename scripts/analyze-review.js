// Diagnoses the player-link review log: is the 83%-unmatched rate mostly
// "genuinely not in Players" (near-zero best-candidate score) or "probably a
// real match that missed the fuzzy threshold" (close to but under 0.82)?
// The latter would mean the threshold or name normalization in
// src/matching/link-players.js needs work; the former means it's just a
// small/curated Players collection versus a much larger pool of gamer tags.
//
// Usage:
//   node scripts/analyze-review.js                          # latest log in logs/
//   node scripts/analyze-review.js logs/player_link_review_2026-08-09T03-24-03-155Z.json
const fs = require('fs');
const path = require('path');

const FUZZY_THRESHOLD = 0.82; // must match src/matching/link-players.js

function findLatestReviewLog() {
  const logsDir = path.join(__dirname, '..', 'logs');
  const files = fs.readdirSync(logsDir).filter((f) => f.startsWith('player_link_review_') && f.endsWith('.json'));
  if (files.length === 0) return null;
  files.sort(); // ISO timestamps in the filename sort chronologically
  return path.join(logsDir, files[files.length - 1]);
}

function main() {
  const filePath = process.argv[2]
    ? path.resolve(process.argv[2])
    : findLatestReviewLog();

  if (!filePath || !fs.existsSync(filePath)) {
    console.error('No review log found. Pass a path explicitly or run the pipeline first.');
    process.exit(1);
  }

  console.log(`Reading ${filePath} ...`);
  const entries = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  console.log(`Total unmatched entrants: ${entries.length}`);

  const buckets = { '0 (no candidate at all)': 0, '0.01-0.4': 0, '0.4-0.6': 0, '0.6-0.75': 0, '0.75-0.82 (near miss)': 0 };
  entries.forEach((e) => {
    const s = e.bestScore || 0;
    if (s === 0) buckets['0 (no candidate at all)'] += 1;
    else if (s < 0.4) buckets['0.01-0.4'] += 1;
    else if (s < 0.6) buckets['0.4-0.6'] += 1;
    else if (s < 0.75) buckets['0.6-0.75'] += 1;
    else buckets['0.75-0.82 (near miss)'] += 1;
  });

  console.log('\nScore distribution:');
  Object.entries(buckets).forEach(([range, count]) => {
    const pct = ((count / entries.length) * 100).toFixed(1);
    console.log(`  ${range}: ${count} (${pct}%)`);
  });

  const nearMisses = entries
    .filter((e) => (e.bestScore || 0) >= 0.75 && (e.bestScore || 0) < FUZZY_THRESHOLD)
    .sort((a, b) => b.bestScore - a.bestScore);

  console.log(`\nTop 25 near-misses (score >= 0.75, just under the ${FUZZY_THRESHOLD} threshold):`);
  nearMisses.slice(0, 25).forEach((e) => {
    console.log(`  ${e.bestScore.toFixed(3)}  "${e.rawName}"  vs  "${e.bestCandidate}"`);
  });

  const zeroScore = entries.filter((e) => (e.bestScore || 0) === 0).length;
  console.log(
    `\nSummary: ${zeroScore} (${((zeroScore / entries.length) * 100).toFixed(1)}%) had no similar name in Players ` +
    `at all — these are just gamer tags not in your Players collection. ${nearMisses.length} ` +
    `(${((nearMisses.length / entries.length) * 100).toFixed(1)}%) were close-but-under-threshold — ` +
    `check the list above for whether the threshold is too strict or these are coincidental near-matches.`
  );
}

main();
