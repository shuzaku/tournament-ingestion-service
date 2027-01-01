// Works out the changes that split one player page between the people on it.
// Pure, no Mongo access, so it's directly testable.

/**
 * @param {{ _id, Name }} page
 * @param {object[]} entrants every entrant linked to the page
 * @param {{ keep: number[], move: number[], leave?: number[] }} accounts whose
 *   account is whose. `leave` ones stay as they are, for when it isn't known;
 *   any other account comes off the page
 * @param {{ unlinked?: object[], existing?: boolean }} options
 *   unlinked: entrants linked to nobody, to link too when their account is kept
 *   or moved. existing: the accounts move to a page that is already there
 * @returns {{ keep: object[], move: object[], off: object[], left: object[], noAccount: object[] }}
 *   entrant changes as { entrantId, account, before, after }. `after.PlayerId`
 *   is 'NEW' for the page they move to. noAccount: left alone, nothing says whose they are.
 */
function planSplit(page, entrants, { keep, move, leave = [] }, { unlinked = [], existing = false } = {}) {
  const named = [...keep, ...move, ...leave];
  const twice = named.filter((a, i) => named.indexOf(a) !== i);
  if (twice.length) throw new Error(`account ${twice.join(', ')} is named twice`);
  if (!keep.length || !move.length) throw new Error('name at least one account to keep and one to move');
  const present = new Set(entrants.map((e) => e.StartggPlayerId));
  const missing = named.filter((a) => !present.has(a));
  if (missing.length) throw new Error(`account ${missing.join(', ')} is not on this page`);

  const plan = { keep: [], move: [], off: [], left: [], noAccount: [] };
  const claimed = unlinked.filter((e) => e.StartggPlayerId != null && !e.PlayerId && [...keep, ...move].includes(e.StartggPlayerId));
  // The importer follows an account that was linked by hand. On a page that is
  // already there, 'account' avoids claiming the whole page for it.
  const method = existing ? 'account' : 'manual';
  for (const e of [...entrants, ...claimed]) {
    const account = e.StartggPlayerId;
    const before = { PlayerId: e.PlayerId || null, MatchMethod: e.MatchMethod, MatchConfidence: e.MatchConfidence, NotPlayerId: e.NotPlayerId || null };
    const row = { entrantId: e._id, account, before };
    if (account == null) plan.noAccount.push(row);
    else if (leave.includes(account)) plan.left.push(row);
    else if (keep.includes(account)) plan.keep.push({ ...row, after: { ...before, PlayerId: page._id, MatchMethod: 'manual', MatchConfidence: 1 } });
    else if (move.includes(account)) plan.move.push({ ...row, after: { PlayerId: 'NEW', MatchMethod: method, MatchConfidence: 1, NotPlayerId: page._id } });
    else plan.off.push({ ...row, after: { ...before, PlayerId: null, MatchMethod: 'unmatched', NotPlayerId: page._id } });
  }
  return plan;
}

module.exports = { planSplit };
