// Decides what to do with each named missing player: bring the page back, join
// a page that exists, or hold it for a person to decide. Pure, saves nothing.
//
// A page comes back under its old id, so the videos that list that id work
// again without being edited. When several missing ids are one person, one id
// becomes the page and the videos of the others are pointed at it.
const stringSimilarity = require('string-similarity');
const { alnum, clean } = require('./suggest-missing-players');

const USABLE = new Set(['Description and bracket agree', 'Description only', 'Bracket time only']);
const shares = (a, b) => [...a].some((x) => b.has(x));
// "Bigdame21" and "bigdame", "TheMightyUnjust" and "MightyUnjust".
const bare = (s) => alnum(s).replace(/^the(?=.{4})/, '').replace(/(?<=.{4})\d+$/, '');
const sameName = (a, b) => alnum(a) === alnum(b) || bare(a) === bare(b);
const most = (list) => {
  const n = new Map();
  list.forEach((x) => n.set(x, (n.get(x) || 0) + 1));
  return [...n].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0];
};

/**
 * rows:    [{ matchId, missingId, name, sureness, account, linkedTo, notPage, gameId, event }]
 *          account = start.gg account of the bracket entrant, linkedTo = page it is on
 * pages:   [{ id, name, accounts: Set, games: Set }]
 * skip:    Set of missing ids to leave alone
 * decisions: { [held name]: { join: pageId } or { create: name } }
 * Returns { create, join, hold }, each [{ name, ids, videos, ... }]
 */
function planRestoredPlayers({ rows, pages, skip = new Set(), decisions = {} }) {
  const people = new Map();
  for (const r of rows) {
    if (!USABLE.has(r.sureness) || skip.has(r.missingId)) continue;
    const p = people.get(r.missingId) || { id: r.missingId, names: [], videos: [], accounts: new Set(), linked: new Set(), not: new Set(), games: new Set(), events: new Set(), evidence: new Set() };
    p.names.push(clean(r.name)); p.videos.push(r.matchId); p.evidence.add(r.sureness);
    if (r.account) p.accounts.add(String(r.account));
    if (r.linkedTo) p.linked.add(r.linkedTo);
    if (r.notPage) p.not.add(r.notPage);
    if (r.gameId) p.games.add(r.gameId);
    if (r.event) p.events.add(r.event);
    people.set(r.missingId, p);
  }

  // One person: the same start.gg account, or the same name.
  const parent = new Map([...people.keys()].map((id) => [id, id]));
  const root = (id) => { while (parent.get(id) !== id) id = parent.get(id); return id; };
  const first = new Map();
  for (const p of people.values()) {
    for (const k of [`name ${alnum(most(p.names))}`, ...[...p.accounts].map((a) => `account ${a}`)]) {
      if (first.has(k)) parent.set(root(p.id), root(first.get(k))); else first.set(k, p.id);
    }
  }
  const groups = new Map();
  for (const p of people.values()) groups.set(root(p.id), [...(groups.get(root(p.id)) || []), p]);

  const byName = new Map();
  for (const p of pages) { const k = alnum(p.name); if (k) byName.set(k, [...(byName.get(k) || []), p]); }
  const byId = new Map(pages.map((p) => [p.id, p]));
  const all = (group, f) => new Set(group.flatMap((p) => [...p[f]]));
  const out = { create: [], join: [], hold: [] };

  for (const group of groups.values()) {
    group.sort((a, b) => b.videos.length - a.videos.length || (a.id < b.id ? -1 : 1));
    const [accounts, linked, not, games] = ['accounts', 'linked', 'not', 'games'].map((f) => all(group, f));
    const names = group.flatMap((p) => p.names);
    const g = { name: most(names), names: [...new Set(names)], ids: group.map((p) => p.id), videos: [...new Set(group.flatMap((p) => p.videos))], accounts: [...accounts], games: [...games], events: [...all(group, 'events')], evidence: [...all(group, 'evidence')] };
    const hold = (reason, page) => out.hold.push({ ...g, reason, page: page || null });
    const join = (page, why) => out.join.push({ ...g, page: { id: page.id, name: page.name }, why });

    if (accounts.size > 1) { hold('two start.gg accounts use this name'); continue; }
    if (linked.size > 1) { hold('the accounts are on different pages'); continue; }
    // Different games at different events, and not all on one account, may be two
    // people with one name.
    if (group.length > 1 && games.size > 1 && g.events.length > 1 && group.some((p) => !p.accounts.size)) { hold('same name in different games at different events'); continue; }
    if (linked.size) {
      // The old import linked the closest name, so a link to a different name is
      // not proof.
      const page = byId.get([...linked][0]);
      if (g.names.some((n) => sameName(n, page.name))) join(page, 'same start.gg account');
      else hold('the start.gg account is on a page with another name', page);
      continue;
    }

    const same = [...new Set(g.names.flatMap((n) => byName.get(alnum(n)) || []))];
    if (same.length > 1) { hold(`${same.length} pages have this name`, same[0]); continue; }
    if (same.length) {
      const page = same[0];
      if (not.has(page.id)) hold('the page with this name is known to be someone else', page);
      else if (shares(accounts, page.accounts)) join(page, 'same start.gg account');
      else if (accounts.size && page.accounts.size) hold('the page with this name has another start.gg account', page);
      else if (shares(games, page.games)) join(page, 'same name and game');
      else hold('the page with this name plays other games', page);
      continue;
    }
    const owner = pages.find((p) => shares(accounts, p.accounts));
    if (owner) { hold('the start.gg account is on a page with another name', owner); continue; }
    const near = pages.filter((p) => shares(games, p.games) && alnum(p.name).length >= 5).map((p) => ({ p, s: stringSimilarity.compareTwoStrings(alnum(p.name), alnum(g.name)) })).filter((x) => x.s >= 0.85).sort((a, b) => b.s - a.s)[0];
    if (near) { hold('a page in this game has almost the same name', near.p); continue; }
    out.create.push(g);
  }

  // A person's decision about someone who was held.
  out.hold = out.hold.filter((g) => {
    const d = decisions[g.name];
    if (!d) return true;
    if (d.join) {
      const page = byId.get(d.join);
      if (!page) throw new Error(`${g.name}: there is no page ${d.join}`);
      out.join.push({ ...g, page: { id: page.id, name: page.name }, why: 'decided by hand' });
    } else {
      if (pages.some((p) => p.name.toLowerCase() === d.create.toLowerCase())) throw new Error(`${g.name}: there is already a page called ${d.create}`);
      out.create.push({ ...g, name: d.create, page: null, reason: 'decided by hand' });
    }
    return false;
  });

  // Nobody plays themselves.
  const target = new Map();
  for (const g of [...out.create, ...out.join]) for (const id of g.ids) target.set(id, g);
  const sides = new Map();
  for (const r of rows) if (target.has(r.missingId)) sides.set(r.matchId, [...(sides.get(r.matchId) || []), target.get(r.missingId)]);
  const clash = new Set([...sides.values()].filter((s) => s.length > 1 && s[0] === s[1]).map((s) => s[0]));
  for (const r of rows) {
    const g = target.get(r.missingId);
    if (g && g.page && r.opponentId === g.page.id) clash.add(g);
  }
  for (const k of ['create', 'join']) {
    out.hold.push(...out[k].filter((g) => clash.has(g)).map((g) => ({ ...g, reason: 'would be playing themselves', page: g.page || null })));
    out[k] = out[k].filter((g) => !clash.has(g));
  }
  return out;
}

module.exports = { planRestoredPlayers };
