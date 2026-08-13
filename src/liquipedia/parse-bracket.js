// Parses entrants / sets / standings out of Liquipedia tournament wikitext.
//
// Companion to normalize.js, which only reads the `{{Infobox league}}` block.
// Everything here is hand-rolled brace-matching for the same reason: we need a
// handful of well-known templates, not a general wikitext engine.
//
// Shapes verified live (Aug 2026) against Capcom Cup/12, Topanga
// Championship/7 and Tekken World Tour Finals/2025:
//
//   Match (on bracket SUBPAGES, never the main tournament page):
//     {{Match|bestof=9 |date=2026-03-11 11:30 {{abbr/JST}} |twitch=|vod=
//       |opponent1={{SoloOpponent|Blaz|flag=|score=5}}
//       |opponent2={{SoloOpponent|Chris Tatarian|flag=|score=1}}
//       |map1={{Map |o1p1={{Chars|sagat}} |o2p1={{Chars|ken}} |score1=2|score2=1|winner=1}}
//     }}
//
//   Matches are keyed by the param that holds them, inside either a
//   {{Bracket|Bracket/16|id=...|R1M1={{Match...}}}} or a {{Matchlist|...|M1=...}}:
//   that key ("R1M1", "M3") is the only round information available, so it
//   becomes RoundText.
//
//   Participants (main page):
//     {{ParticipantTable|...|{{ParticipantSection|title=...
//       |{{SoloOpponent|gachikun|flag=jp|chars=Rashid|team=Good 8 Squad}} }}}}
//
//   Prize pool / placements (main page):
//     {{SoloPrizePool|cutafter=8|tournament1=Capcom Cup/12/First Phase
//       |{{Slot|place=1|usdprize=1,000,000|{{Opponent|Name|chars=ed}}}}
//       |{{Slot|place=5-8|usdprize=10000|{{Opponent|...}}|{{Opponent|...}}}} }}
//
//   IMPORTANT: on pages that pass `tournamentN=` params, Liquipedia resolves
//   the slot opponents from those subpages' results via LPDB, so the inline
//   {{Opponent}} stubs have an EMPTY name (`{{Opponent||flag=|chars=ed}}`).
//   Those placements are real but anonymous in the wikitext — callers get them
//   back with `name: null` and should fall back to bracket-derived placement.

const { splitTemplateParams } = require('./normalize');

function stripComments(text) {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

// Index of the first `|` at nesting depth 0 (ignores pipes inside {{ }} / [[ ]]).
function topLevelPipeIndex(text) {
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const two = text.slice(i, i + 2);
    if (two === '{{' || two === '[[') { depth += 1; i += 2; continue; }
    if (two === '}}' || two === ']]') { depth = Math.max(0, depth - 1); i += 2; continue; }
    if (text[i] === '|' && depth === 0) return i;
    i += 1;
  }
  return -1;
}

// Every template in the text, at any nesting depth, with its source span.
// Returns innermost-first (a template is emitted when its closing braces are
// reached), which is what lets us find {{Match}} inside {{Bracket}}.
function scanTemplates(text) {
  const found = [];
  const stack = [];
  let i = 0;

  while (i < text.length) {
    if (text.startsWith('{{', i)) {
      stack.push(i);
      i += 2;
    } else if (text.startsWith('}}', i)) {
      const start = stack.pop();
      if (start != null) {
        const inner = text.slice(start + 2, i);
        const pipe = topLevelPipeIndex(inner);
        found.push({
          name: (pipe === -1 ? inner : inner.slice(0, pipe)).trim(),
          body: pipe === -1 ? '' : inner.slice(pipe + 1),
          start,
          end: i + 2,
        });
      }
      i += 2;
    } else {
      i += 1;
    }
  }
  return found;
}

function templatesNamed(text, nameRe) {
  return scanTemplates(text).filter((t) => nameRe.test(t.name));
}

// Splits a template body into { positional: [...], named: {...} }.
function parseParams(body) {
  const positional = [];
  const named = {};
  splitTemplateParams(body).forEach((raw) => {
    const eq = raw.indexOf('=');
    // An `=` only counts as a named param if it sits before any nested
    // template — otherwise `{{Opponent|Name|chars=x}}`-style values would be
    // mis-split on the inner template's own `=`.
    const brace = raw.indexOf('{{');
    if (eq !== -1 && (brace === -1 || eq < brace)) {
      named[raw.slice(0, eq).trim().toLowerCase()] = raw.slice(eq + 1).trim();
    } else if (raw.trim() !== '') {
      positional.push(raw.trim());
    } else {
      positional.push('');
    }
  });
  return { positional, named };
}

function toNum(v) {
  if (v == null || v === '') return null;
  const cleaned = String(v).replace(/[^0-9.\-]/g, '');
  if (cleaned === '' || cleaned === '-' || cleaned === '.') return null;
  const n = Number(cleaned);
  return Number.isNaN(n) ? null : n;
}

// Team brackets record walkovers/forfeits as `score=W` / `score=L` rather than
// a number (verified on Topanga Charity Cup/15/Bracket). Those carry the
// outcome but no scoreline — returning 0 for both sides would invent a bogus
// 0-0 draw, so keep the number null and surface the outcome separately.
const WIN_TOKENS = /^(w|win)$/i;
const LOSS_TOKENS = /^(l|loss|ff|dq|ff\/dq)$/i;

function parseScore(raw) {
  if (raw == null || raw === '') return { value: null, outcome: null };
  const token = String(raw).trim();
  if (WIN_TOKENS.test(token)) return { value: null, outcome: 'W' };
  if (LOSS_TOKENS.test(token)) return { value: null, outcome: 'L' };
  return { value: toNum(token), outcome: null };
}

// Opponent templates all share one shape — only the prefix varies by event
// format: {{SoloOpponent|Blaz|flag=jp|score=5}} for 1v1,
// {{TeamOpponent|Team Cloud805|score=2}} for team events, bare {{Opponent}}
// inside prize pool slots.
const OPPONENT_TEMPLATE = /^(Solo|Team|Duo|Trio|Literal)?Opponent$/i;

// The display name is the first positional param; it is empty on
// LPDB-resolved prize pool slots (see header note).
function parseOpponent(templateBody) {
  const { positional, named } = parseParams(templateBody);
  const rawName = (positional[0] || '').trim();
  // Strip wikilink syntax: [[Blaz|Blaz (player)]] -> Blaz
  const name = rawName
    .replace(/^\[\[([^|\]]+)(\|[^\]]*)?\]\]$/, '$1')
    .replace(/\{\{[^}]*\}\}/g, '')
    .trim();
  const score = parseScore(named.score);
  return {
    name: name || null,
    flag: named.flag || null,
    score: score.value,
    outcome: score.outcome,
    team: named.team || null,
    chars: named.chars ? named.chars.split(',').map((c) => c.trim()).filter(Boolean) : [],
  };
}

// Finds the `|KEY=` immediately preceding a template span — that's the bracket
// slot ("R1M1") or matchlist slot ("M3") the match is filed under.
function precedingParamKey(text, start) {
  const before = text.slice(Math.max(0, start - 40), start);
  const m = /\|\s*([A-Za-z][A-Za-z0-9]*)\s*=\s*$/.exec(before);
  return m ? m[1] : null;
}

// A single {{Match|...}} -> normalized set.
function parseMatch(matchBody, roundText) {
  const { named } = parseParams(matchBody);

  const readOpponent = (key) => {
    const raw = named[key];
    if (!raw) return null;
    const inner = templatesNamed(raw, OPPONENT_TEMPLATE);
    // Take the outermost match (last emitted wins on ties at same depth).
    const chosen = inner.length ? inner[inner.length - 1] : null;
    return chosen ? parseOpponent(chosen.body) : null;
  };

  const o1 = readOpponent('opponent1');
  const o2 = readOpponent('opponent2');

  // Per-game rows: {{Map|o1p1={{Chars|sagat}}|score1=2|score2=1|winner=1}}.
  // `finished=skip` marks unplayed games in a padded best-of.
  const maps = templatesNamed(matchBody, /^Map$/i)
    .map((t) => parseParams(t.body).named)
    .filter((m) => String(m.finished || '').toLowerCase() !== 'skip');

  let score1 = o1 ? o1.score : null;
  let score2 = o2 ? o2.score : null;

  // Older/simpler pages omit opponent `score=` and only mark per-map winners —
  // fall back to counting those so the set still gets a scoreline.
  if (score1 == null && score2 == null && maps.length) {
    const wins = maps.reduce((acc, m) => {
      if (String(m.winner) === '1') acc[0] += 1;
      else if (String(m.winner) === '2') acc[1] += 1;
      return acc;
    }, [0, 0]);
    if (wins[0] || wins[1]) { [score1, score2] = wins; }
  }

  let winner = toNum(named.winner);
  if (!winner && score1 != null && score2 != null && score1 !== score2) {
    winner = score1 > score2 ? 1 : 2;
  }
  // Walkover/forfeit: `score=W` on one side is the only outcome signal.
  if (!winner) {
    if (o1 && o1.outcome === 'W') winner = 1;
    else if (o2 && o2.outcome === 'W') winner = 2;
    else if (o1 && o1.outcome === 'L') winner = 2;
    else if (o2 && o2.outcome === 'L') winner = 1;
  }

  return {
    roundText: roundText || null,
    bestOf: toNum(named.bestof),
    date: (named.date || '').replace(/\{\{[^}]*\}\}/g, '').trim() || null,
    vod: named.vod || null,
    opponent1: o1,
    opponent2: o2,
    score1,
    score2,
    winner: winner || null,
    gameCount: maps.length,
  };
}

// All matches on a page, with their bracket/matchlist slot as round text.
function parseMatches(wikitext) {
  const text = stripComments(wikitext || '');
  return templatesNamed(text, /^Match$/i)
    .map((t) => parseMatch(t.body, precedingParamKey(text, t.start)))
    // A match with neither side named carries no information.
    .filter((m) => (m.opponent1 && m.opponent1.name) || (m.opponent2 && m.opponent2.name));
}

// {{ParticipantTable}} / {{ParticipantSection}} entries on the main page.
function parseParticipants(wikitext) {
  const text = stripComments(wikitext || '');
  const tables = templatesNamed(text, /^Participant(Table|Section)$/i);
  const out = [];
  const seen = new Set();

  tables.forEach((table) => {
    templatesNamed(table.body, OPPONENT_TEMPLATE).forEach((t) => {
      const o = parseOpponent(t.body);
      if (!o.name) return;
      const key = o.name.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push(o);
    });
  });

  return out;
}

// `place=5-8` means every opponent in that slot finished 5th-8th; start.gg
// reports the same situation as placement 5 for all of them, so take the
// lower bound and stay consistent with the start.gg path.
function parsePlace(raw) {
  if (!raw) return null;
  const m = /(\d+)/.exec(String(raw));
  return m ? Number(m[1]) : null;
}

// {{SoloPrizePool|...|{{Slot|place=1|usdprize=...|{{Opponent|...}}}}}}
function parseStandings(wikitext) {
  const text = stripComments(wikitext || '');
  const out = [];

  templatesNamed(text, /^Slot$/i).forEach((slot) => {
    const { named } = parseParams(slot.body);
    const placement = parsePlace(named.place);
    if (placement == null) return;

    const prize = toNum(named.usdprize);
    const opponents = templatesNamed(slot.body, OPPONENT_TEMPLATE);

    if (opponents.length === 0) {
      out.push({ placement, prize, name: null, resolvedFromSubpages: true });
      return;
    }

    opponents.forEach((t) => {
      const o = parseOpponent(t.body);
      out.push({
        placement,
        prize,
        name: o.name,
        team: o.team,
        chars: o.chars,
        // Name empty => Liquipedia fills it from the `tournamentN=` subpages
        // via LPDB rather than storing it inline.
        resolvedFromSubpages: !o.name,
      });
    });
  });

  return out;
}

// Subpages referenced by the prize pool as the source of its results — the
// most reliable pointer to where the brackets actually live.
function parsePrizePoolSourcePages(wikitext) {
  const text = stripComments(wikitext || '');
  const pages = [];
  templatesNamed(text, /^(Solo|Team)?PrizePool$/i).forEach((t) => {
    const { named } = parseParams(t.body);
    Object.keys(named)
      .filter((k) => /^tournament\d+$/.test(k))
      .sort()
      .forEach((k) => { if (named[k]) pages.push(named[k].trim()); });
  });
  return [...new Set(pages)];
}

module.exports = {
  scanTemplates,
  templatesNamed,
  parseParams,
  parseOpponent,
  parseMatch,
  parseMatches,
  parseParticipants,
  parseStandings,
  parsePrizePoolSourcePages,
};
