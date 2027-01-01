// Works out the changes that split one player page between the people on it.
// Pure, no Mongo access, so it's directly testable.

/**
 * @param {{ _id, Name }} page
 * @param {object[]} entrants every entrant linked to the page
 * @param {{ keep: number[], move: number[] }} accounts whose account is whose;
 *   any other account comes off the page
 * @returns {{ keep: object[], move: object[], off: object[], noAccount: object[] }}
 *   entrant changes as { entrantId, account, before, after }. `after.PlayerId`
 *   is 'NEW' for the new page. noAccount: left alone, nothing says whose they are.
 */
function planSplit(page, entrants, { keep, move }) {
  const both = keep.filter((a) => move.includes(a));
  if (both.length) throw new Error(`account ${both.join(', ')} can't both stay and move`);
  if (!keep.length || !move.length) throw new Error('name at least one account to keep and one to move');
  const present = new Set(entrants.map((e) => e.StartggPlayerId));
  const missing = [...keep, ...move].filter((a) => !present.has(a));
  if (missing.length) throw new Error(`account ${missing.join(', ')} is not on this page`);

  const plan = { keep: [], move: [], off: [], noAccount: [] };
  for (const e of entrants) {
    const account = e.StartggPlayerId;
    const before = { PlayerId: e.PlayerId, MatchMethod: e.MatchMethod, MatchConfidence: e.MatchConfidence, NotPlayerId: e.NotPlayerId || null };
    const row = { entrantId: e._id, account, before };
    if (account == null) plan.noAccount.push(row);
    // 'manual' makes the import follow the account from now on.
    else if (keep.includes(account)) plan.keep.push({ ...row, after: { ...before, MatchMethod: 'manual', MatchConfidence: 1 } });
    else if (move.includes(account)) plan.move.push({ ...row, after: { PlayerId: 'NEW', MatchMethod: 'manual', MatchConfidence: 1, NotPlayerId: page._id } });
    else plan.off.push({ ...row, after: { ...before, PlayerId: null, MatchMethod: 'unmatched', NotPlayerId: page._id } });
  }
  return plan;
}

module.exports = { planSplit };
