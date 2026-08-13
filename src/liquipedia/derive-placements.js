// Derives final placements from parsed bracket sets, for the tournaments whose
// prize pool leaves them nameless.
//
// Why this exists: on pages that pass `tournamentN=` params to the prize pool,
// Liquipedia resolves the placement names from the bracket subpages via LPDB,
// so the inline {{Opponent}} stubs are blank. In practice that hits exactly the
// placements that matter — a real backfilled major came back with
// {17:8, 25:8, 33:16, 49:16} and no champion at all.
//
// Design bias: a WRONG 1st place is worse than no 1st place. Every rule here
// refuses rather than guesses, and each derived row carries a confidence.
//
// Round keys are the only structural signal available. Verified live:
//   Capcom Cup/12 "Third Phase"  -> {1:8, 2:4, 3:2, 4:1}   single elimination
//   TWT Finals/2025 "Bracket"    -> {1:8, 2:12, 3:8, 4:2, 5:4, 6:1, 7:2, 8:1}
//                                   double elimination (rounds don't halve)
//   Group/round-robin phases use {{Matchlist}} with M1..Mn keys and no RxMy at
//   all, so they're excluded automatically.

const QUALIFIER_PHASE = /qualifier|lcq|last[ _]chance|pools?|group|swiss|redemption/i;

function parseRoundKey(roundText) {
  const m = /^R(\d+)M(\d+)$/i.exec(String(roundText || '').trim());
  if (!m) return null;
  return { round: Number(m[1]), match: Number(m[2]) };
}

// Groups sets into phases, keeping only those with usable RxMy round keys.
function bracketPhases(sets) {
  const phases = new Map();

  sets.forEach((s) => {
    const key = parseRoundKey(s.RoundText);
    if (!key) return;
    const name = s.PhaseName || '(main)';
    if (!phases.has(name)) phases.set(name, { name, sets: [], rounds: new Map() });
    const p = phases.get(name);
    p.sets.push({ ...s, _round: key.round, _match: key.match });
    p.rounds.set(key.round, (p.rounds.get(key.round) || 0) + 1);
  });

  return [...phases.values()];
}

// A finals bracket ends in exactly one match. Group phases repeat R1M1 across
// many groups, so their deepest round has several matches and they drop out here.
function isCandidateFinalsPhase(phase) {
  const maxRound = Math.max(...phase.rounds.keys());
  return phase.rounds.get(maxRound) === 1;
}

function finalSetOf(phase) {
  const maxRound = Math.max(...phase.sets.map((s) => s._round));
  return phase.sets.find((s) => s._round === maxRound) || null;
}

function entrantsIn(phase) {
  const set = new Set();
  phase.sets.forEach((s) => {
    if (s.Entrant1Key) set.add(s.Entrant1Key);
    if (s.Entrant2Key) set.add(s.Entrant2Key);
  });
  return set;
}

// Single elimination halves every round (8,4,2,1). Anything else — double
// elimination, swiss, repechage — gets only 1st/2nd derived.
function looksSingleElimination(phase) {
  const rounds = [...phase.rounds.keys()].sort((a, b) => a - b);
  if (rounds.length < 2) return false;
  for (let i = 1; i < rounds.length; i += 1) {
    if (rounds[i] !== rounds[i - 1] + 1) return false; // gap in rounds
    const prev = phase.rounds.get(rounds[i - 1]);
    const cur = phase.rounds.get(rounds[i]);
    if (cur * 2 !== prev) return false;
  }
  return phase.rounds.get(rounds[rounds.length - 1]) === 1;
}

/**
 * Picks the one phase that decides the tournament.
 * Returns { phase, reason } or { phase: null, reason } when it can't tell.
 */
function selectFinalsPhase(sets) {
  const phases = bracketPhases(sets).filter((p) => p.sets.length > 0);
  let candidates = phases.filter(isCandidateFinalsPhase);

  if (candidates.length === 0) return { phase: null, reason: 'no phase ends in a single match' };
  if (candidates.length === 1) return { phase: candidates[0], reason: 'only candidate' };

  // A qualifier's champion goes on to play in the main bracket, so a phase
  // whose winner turns up in another candidate phase cannot be the finals.
  // (Verified against TWT Finals/2025, which has both "Bracket" and
  // "Last Chance Qualifier/Bracket" ending in a single match — and the LCQ is
  // the LARGER of the two, so size alone would pick the wrong one.)
  const withChampion = candidates.map((p) => {
    const fs = finalSetOf(p);
    const champ = fs && fs.WinnerEntrantKey ? fs.WinnerEntrantKey : null;
    return { phase: p, champ };
  });

  let survivors = withChampion.filter(({ phase, champ }) => {
    if (!champ) return false;
    return !withChampion.some(({ phase: other }) => other !== phase && entrantsIn(other).has(champ));
  });

  // Fall back to name heuristics if that didn't disambiguate.
  if (survivors.length !== 1) {
    const named = (survivors.length ? survivors : withChampion).filter(
      ({ phase }) => !QUALIFIER_PHASE.test(phase.name)
    );
    if (named.length === 1) return { phase: named[0].phase, reason: 'only non-qualifier candidate' };
    return { phase: null, reason: `ambiguous finals phase (${candidates.length} candidates)` };
  }

  return { phase: survivors[0].phase, reason: 'champion appears in no other bracket' };
}

/**
 * @param {Array} sets  toDbShape().sets — needs RoundText, PhaseName, entrant keys, WinnerEntrantKey
 * @returns {{ placements: Array, meta: object }}
 *   placements: [{ EntrantKey, Placement, Confidence, DerivedFrom }]
 */
function derivePlacements(sets) {
  const meta = { finalsPhase: null, reason: null, format: null, derived: 0 };
  const { phase, reason } = selectFinalsPhase(sets || []);
  meta.reason = reason;
  if (!phase) return { placements: [], meta };

  meta.finalsPhase = phase.name;

  const final = finalSetOf(phase);
  if (!final || !final.WinnerEntrantKey || !final.Entrant1Key || !final.Entrant2Key) {
    meta.reason = 'final set incomplete';
    return { placements: [], meta };
  }

  const champion = final.WinnerEntrantKey;
  const runnerUp = final.Entrant1Key === champion ? final.Entrant2Key : final.Entrant1Key;

  // Double-elimination bracket reset. If the grand final was won by the player
  // who arrived from the losers bracket, they've only levelled the set count —
  // a reset match decides the title. Liquipedia frequently doesn't record that
  // reset, so the last set on the page is NOT the result.
  //
  // Caught a real wrong champion: CPT 2026 World Warrior Spain-Portugal #1 had
  //   R4M1 naru 1-3 tomoecunha   (tomoecunha unbeaten, winners side)
  //   R5M1 tomoecunha 2-3 naru   (naru wins the grand final)
  // and start.gg records tomoeCunha as #1. Taking R5M1 at face value inverted
  // the podium. Detect it by prior losses inside the phase and refuse.
  const priorLosses = (entrantKey) =>
    phase.sets.filter(
      (s) =>
        s !== final &&
        s.WinnerEntrantKey &&
        s.WinnerEntrantKey !== entrantKey &&
        (s.Entrant1Key === entrantKey || s.Entrant2Key === entrantKey)
    ).length;

  if (priorLosses(champion) > 0 && priorLosses(runnerUp) === 0) {
    meta.reason = 'grand final won by a losers-bracket player with no reset match recorded — result ambiguous';
    meta.format = 'double-elimination (unresolved reset)';
    return { placements: [], meta };
  }

  const placements = [
    { EntrantKey: champion, Placement: 1, Confidence: 'high', DerivedFrom: `${phase.name} ${final.RoundText}` },
    { EntrantKey: runnerUp, Placement: 2, Confidence: 'high', DerivedFrom: `${phase.name} ${final.RoundText}` },
  ];

  const single = looksSingleElimination(phase);
  meta.format = single ? 'single-elimination' : 'other (1st/2nd only)';

  if (single) {
    // In a clean single-elim bracket, everyone knocked out in round r shares a
    // placement, and that placement is (players still alive after round r) + 1.
    const rounds = [...phase.rounds.keys()].sort((a, b) => b - a);
    const seen = new Set([champion, runnerUp]);

    rounds.forEach((r) => {
      const matchesThisRound = phase.rounds.get(r);
      // Losers of round r finish tied at (2 * matchesThisRound) + 1 ...
      // e.g. quarter-finals (4 matches) -> losers are 5th-8th, placement 5.
      const placement = matchesThisRound * 2 + 1;
      if (placement <= 2) return; // the final itself, already handled

      phase.sets
        .filter((s) => s._round === r && s.WinnerEntrantKey)
        .forEach((s) => {
          const loser = s.Entrant1Key === s.WinnerEntrantKey ? s.Entrant2Key : s.Entrant1Key;
          if (!loser || seen.has(loser)) return;
          seen.add(loser);
          placements.push({
            EntrantKey: loser,
            Placement: placement,
            Confidence: 'medium',
            DerivedFrom: `${phase.name} R${r}`,
          });
        });
    });
  }

  meta.derived = placements.length;
  return { placements, meta };
}

/**
 * Prize-pool placements are authoritative when Liquipedia actually names them;
 * derived ones only fill the gaps.
 */
function mergePlacements(prizePoolStandings, derived) {
  const named = (prizePoolStandings || []).filter((s) => s.EntrantKey);
  const takenEntrants = new Set(named.map((s) => s.EntrantKey));
  const takenPlacements = new Set(named.map((s) => s.Placement));

  const merged = named.map((s) => ({ ...s, Source: 'prize-pool' }));

  derived.forEach((d) => {
    if (takenEntrants.has(d.EntrantKey)) return;      // already placed by the prize pool
    if (takenPlacements.has(d.Placement)) return;      // don't double-fill a placement
    merged.push({
      EntrantKey: d.EntrantKey,
      Placement: d.Placement,
      PrizeAmount: null,
      RawName: null,
      Source: 'derived',
      Confidence: d.Confidence,
      DerivedFrom: d.DerivedFrom,
    });
  });

  return merged.sort((a, b) => a.Placement - b.Placement);
}

module.exports = {
  derivePlacements,
  mergePlacements,
  selectFinalsPhase,
  looksSingleElimination,
  parseRoundKey,
};
