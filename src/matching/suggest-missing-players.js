// Works out who the players are in tournament videos whose player page was
// deleted. Pure: takes rows, returns suggestions, saves nothing.
//
// Evidence, strongest first:
//   description  the recording's description names both players at the clip's start
//   same-id      the same missing id was named by another video
//   bracket      the known opponent's only bracket set that fits the clip's time
const stringSimilarity = require('string-similarity');

const alnum = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const clean = (s) => String(s || '').split('|').pop().trim();

function seconds(text, length) {
  const parts = String(text).split(':').map((x) => Number(x) || 0);
  if (parts.length !== 3) return parts[0] * 60 + (parts[1] || 0);
  const s = parts[0] * 3600 + parts[1] * 60 + parts[2];
  // Spreadsheets turned "26:45" into "26:45:00". Undo it when the clip could not
  // otherwise fit in the recording.
  if (parts[2] === 0 && (length ? s > length + 5 : parts[0] > 12)) return parts[0] * 60 + parts[1];
  return s;
}

// "PUR|Fireblade (Jin)" -> "Fireblade"
function sideName(side) {
  return clean(side.replace(/\s*[([][^()[\]]*[)\]]?\s*$/, ''));
}

// Lines such as "1:08 iDom (Manon) vs. K-Brad (Cammy)". Lines without two names
// ("2:21:07 Losers Final") are kept with names: null.
function parseDescription(description) {
  return String(description || '').split('\n').flatMap((line) => {
    const m = line.match(/^\W*((?:\d+:)?\d+:\d\d)\W*?\s+(.+)$/);
    if (!m) return [];
    const text = m[2].replace(/^[-–:\s]+/, '').replace(/^(?:winners?|losers?|grand)[^()|]*?\s[-–:]\s+/i, '').replace(/\s[-–]\s+(?:winners?|losers?|grand)\b.*$/i, '');
    const sides = text.split(/\s+vs?\.?\s+/i);
    const names = sides.length === 2 ? sides.map(sideName) : null;
    return [{ start: seconds(m[1]), text: m[2].trim(), names: names && names.every((n) => alnum(n)) ? names : null }];
  });
}

const similar = (a, b) => {
  const [x, y] = [alnum(a), alnum(b)];
  if (!x || !y) return 0;
  if (x === y) return 1;
  // A team name in front: "NBP Layne!" and "Layne!"
  if (Math.min(x.length, y.length) >= 4 && (x.endsWith(y) || y.endsWith(x))) return 0.95;
  return stringSimilarity.compareTwoStrings(x, y);
};

// The one entrant with this name, or null.
function findEntrant(name, entrants) {
  const exact = entrants.filter((e) => alnum(clean(e.RawName)) === alnum(name));
  if (exact.length) return exact.length === 1 ? exact[0] : null;
  const near = entrants.map((e) => ({ e, s: similar(name, clean(e.RawName)) })).filter((x) => x.s >= 0.8).sort((a, b) => b.s - a.s);
  return near.length && (near.length === 1 || near[0].s - near[1].s > 0.05) ? near[0].e : null;
}

const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

/**
 * videos:   [{ _id, VideoUrl, TournamentId, ClipStart, ClipEnd, Team1Players, Team2Players }]
 * players:  Map id -> Name. An id that is not in it is missing.
 * brackets: Map tournamentId -> { entrants, sets }
 * details:  { [VideoUrl]: { start, length, description } }
 * Returns one row per missing player per video.
 */
function suggestMissingPlayers({ videos, players, brackets, details }) {
  const key = (x) => (x == null ? '' : String(x));
  const clips = videos.filter((v) => (v.Team1Players || []).length === 1 && (v.Team2Players || []).length === 1).map((v) => {
    const d = details[v.VideoUrl] || {};
    return {
      video: v, ids: [key(v.Team1Players[0].Id), key(v.Team2Players[0].Id)], bracket: brackets.get(key(v.TournamentId)),
      start: seconds(v.ClipStart, d.length), end: seconds(v.ClipEnd, d.length), live: d.start ? Date.parse(d.start) / 1000 : null,
    };
  });

  // 1. Descriptions.
  const lines = {};
  const named = new Map(); // missing id -> [{ name, clip }]
  let agree = 0; const disagree = [];
  for (const c of clips) {
    const url = c.video.VideoUrl;
    lines[url] = lines[url] || parseDescription((details[url] || {}).description);
    const line = lines[url].filter((l) => l.names && Math.abs(l.start - c.start) <= 6).sort((a, b) => Math.abs(a.start - c.start) - Math.abs(b.start - c.start))[0];
    if (!line) continue;
    c.line = line;
    const known = c.ids.map((id, i) => (players.has(id) ? similar(players.get(id), line.names[i]) : null));
    known.forEach((s, i) => { if (s != null) { if (s >= 0.6) agree++; else { disagree.push({ clip: c, side: i }); } } });
    c.conflict = known.some((s) => s != null && s < 0.6);
    c.ids.forEach((id, i) => {
      if (players.has(id)) return;
      if (!named.has(id)) named.set(id, []);
      named.get(id).push({ name: line.names[i], clip: c });
    });
  }

  // One name per missing id. Votes for a different name make it uncertain.
  const nameOf = new Map();
  for (const [id, votes] of named) {
    const good = votes.filter((v) => !v.clip.conflict);
    const use = good.length ? good : votes;
    const best = use[0].name;
    nameOf.set(id, { name: best, unsure: !good.length || use.some((v) => similar(v.name, best) < 0.6), other: [...new Set(use.map((v) => v.name))] });
  }

  // 2. Bracket times. Each recording gets its usual gap between clip end and
  // bracket finish from the clips where both players are known.
  const entrantOf = (c, id) => {
    if (!c.bracket) return null;
    const linked = c.bracket.entrants.filter((e) => key(e.PlayerId) === id);
    if (linked.length === 1) return linked[0];
    const name = players.get(id) || (nameOf.get(id) && !nameOf.get(id).unsure && nameOf.get(id).name);
    return name ? findEntrant(name, c.bracket.entrants) : null;
  };
  const gap = (c, s) => Date.parse(s.CompletedAt) / 1000 - c.live - c.end;
  const setsOf = (c, e) => c.bracket.sets.filter((s) => [key(s.Entrant1Id), key(s.Entrant2Id)].includes(key(e._id)));
  const gaps = {};
  for (const c of clips) {
    if (!c.live || !c.bracket) continue;
    const [a, b] = c.ids.map((id) => entrantOf(c, id));
    if (!a || !b) continue;
    const near = setsOf(c, a).filter((s) => [key(s.Entrant1Id), key(s.Entrant2Id)].includes(key(b._id))).map((s) => gap(c, s)).sort((x, y) => Math.abs(x) - Math.abs(y))[0];
    if (near != null && Math.abs(near) < 7200) (gaps[c.video.VideoUrl] = gaps[c.video.VideoUrl] || []).push(near);
  }

  // The opponent in the one set of `entrant` that fits this clip's time.
  const opponentByTime = (c, entrant) => {
    const own = gaps[c.video.VideoUrl];
    if (!c.live || !own || own.length < 3) return null;
    const usual = median(own);
    const spread = Math.max(120, median(own.map((g) => Math.abs(g - usual))));
    const fits = setsOf(c, entrant).map((s) => ({ s, off: Math.abs(gap(c, s) - usual) })).sort((a, b) => a.off - b.off);
    if (!fits.length || fits[0].off > Math.max(600, spread * 2)) return null;
    const clear = fits.length === 1 || fits[1].off > fits[0].off * 3 + 300;
    const other = key(fits[0].s.Entrant1Id) === key(entrant._id) ? fits[0].s.Entrant2Id : fits[0].s.Entrant1Id;
    const found = c.bracket.entrants.find((e) => key(e._id) === key(other));
    return found ? { entrant: found, clear, off: Math.round(fits[0].off) } : null;
  };

  const byBracket = new Map(); // id -> [{ entrant, clear, clip }]
  for (let round = 0; round < 3; round++) {
    let added = 0;
    for (const c of clips) {
      if (!c.bracket) continue;
      c.ids.forEach((id, i) => {
        if (players.has(id) || nameOf.has(id)) return;
        const e = entrantOf(c, c.ids[1 - i]);
        const hit = e && opponentByTime(c, e);
        if (!hit) return;
        const list = byBracket.get(id) || [];
        if (list.some((x) => x.clip === c)) return;
        list.push({ ...hit, clip: c }); byBracket.set(id, list); added++;
      });
    }
    // A missing player found in one video helps to place the next.
    for (const [id, list] of byBracket) {
      if (nameOf.has(id)) continue;
      const names = new Set(list.map((x) => alnum(clean(x.entrant.RawName))));
      const clear = names.size === 1 && list.some((x) => x.clear);
      nameOf.set(id, { name: clean(list[0].entrant.RawName), unsure: !clear, bracket: true, other: [...new Set(list.map((x) => clean(x.entrant.RawName)))] });
    }
    if (!added) break;
  }

  // 3. Rows.
  const rows = [];
  for (const c of clips) {
    c.ids.forEach((id, i) => {
      if (players.has(id)) return;
      const n = nameOf.get(id);
      const row = { video: c.video, side: i, missingId: id, opponentId: c.ids[1 - i], name: null, evidence: null, sure: false, line: c.line ? c.line.text : null };
      if (n) {
        const entrant = c.bracket ? findEntrant(n.name, c.bracket.entrants) : null;
        const here = (named.get(id) || []).some((v) => v.clip === c);
        Object.assign(row, {
          name: n.name, entrant, sure: !n.unsure, others: n.other.length > 1 ? n.other : [],
          evidence: n.bracket ? 'bracket' : here ? 'description' : 'same-id',
        });
        if (entrant) {
          const foe = entrantOf(c, c.ids[1 - i]);
          row.metInBracket = foe ? setsOf(c, entrant).some((s) => [key(s.Entrant1Id), key(s.Entrant2Id)].includes(key(foe._id))) : null;
        }
      }
      rows.push(row);
    });
  }
  return { rows, check: { agree, disagree }, skipped: videos.length - clips.length };
}

module.exports = { suggestMissingPlayers, parseDescription, seconds, similar, findEntrant, alnum, clean };
