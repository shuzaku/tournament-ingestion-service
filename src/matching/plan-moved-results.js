// Turns hand-made decisions about single results into changes that
// separate-shared-pages.js can save and undo. Pure, no Mongo access.
const key = (x) => (x == null ? null : String(x));

/**
 * @param {{ _id, TournamentId, RawName, PlayerId, NotPlayerId, StartggPlayerId, MatchMethod, MatchConfidence }[]} entrants
 *   every entrant of the tournaments involved
 * @param {{ _id, Name }[]} players
 * @param {{ entrantId, from, to?, not?, method? }[]} decisions
 *   from: the page it is on now. to: the page it belongs on; without it the
 *   result goes on no page. not: a page the import must never link it to.
 * @returns {{ rows: object[], problems: string[] }}
 */
function planMovedResults({ entrants, players, decisions }) {
  const byId = new Map(entrants.map((e) => [key(e._id), e]));
  const pages = new Map(players.map((p) => [key(p._id), p]));
  const seen = new Set();
  const rows = [];
  const problems = [];
  for (const d of decisions) {
    const e = byId.get(key(d.entrantId));
    const fail = (why) => problems.push(`${e ? e.RawName : d.entrantId}: ${why}`);
    if (!e) { fail('this result no longer exists'); continue; }
    if (seen.has(key(d.entrantId))) { fail('listed twice'); continue; }
    seen.add(key(d.entrantId));
    if (key(e.PlayerId) !== key(d.from)) { fail('it is on another page by now'); continue; }
    if (['manual', 'account'].includes(e.MatchMethod)) { fail('it was linked by hand or by account'); continue; }
    if ([d.to, d.not].some((id) => id && !pages.has(key(id)))) { fail('the chosen page does not exist'); continue; }
    if (key(d.to) && key(d.to) === key(d.not)) { fail('the same page is both right and wrong'); continue; }
    rows.push({
      entrantId: e._id, tournamentId: e.TournamentId, rawName: e.RawName,
      playerName: (pages.get(key(d.from)) || {}).Name, targetName: d.to ? pages.get(key(d.to)).Name : null,
      before: { PlayerId: e.PlayerId, MatchMethod: e.MatchMethod, MatchConfidence: e.MatchConfidence, NotPlayerId: e.NotPlayerId || null },
      after: d.to
        ? { PlayerId: pages.get(key(d.to))._id, MatchMethod: d.method || 'exact-name', MatchConfidence: 1, NotPlayerId: e.NotPlayerId || null }
        : { PlayerId: null, MatchMethod: 'unmatched', MatchConfidence: e.MatchConfidence, NotPlayerId: d.not ? pages.get(key(d.not))._id : e.NotPlayerId || null },
    });
  }
  // One person cannot enter the same event twice.
  const after = new Map(rows.map((r) => [key(r.entrantId), r.after.PlayerId]));
  for (const r of rows.filter((x) => x.after.PlayerId)) {
    const twin = entrants.find((e) => key(e._id) !== key(r.entrantId) && key(e.TournamentId) === key(r.tournamentId)
      && key(after.has(key(e._id)) ? after.get(key(e._id)) : e.PlayerId) === key(r.after.PlayerId));
    if (twin) problems.push(`${r.rawName}: ${r.targetName} is already in that event as ${twin.RawName}`);
  }
  return { rows, problems };
}

module.exports = { planMovedResults };
