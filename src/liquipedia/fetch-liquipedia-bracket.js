// Crawls a Liquipedia tournament page + its bracket subpages and assembles the
// entrants / sets / standings we'd store, WITHOUT touching the database.
//
// Why subpages: the main tournament page carries the infobox, the participant
// table and the prize pool, but zero {{Match}} templates — every bracket lives
// on a subpage ("Capcom Cup/12/Third Phase"). Verified live against three
// tournaments; see parse-bracket.js's header for the exact shapes.
//
// Every request goes through client.js's rate limiter (1 req/2s, descriptive
// User-Agent, in-process cache), so a whole run stays inside Liquipedia's API
// terms of use. Callers must keep this serial for the same reason.

const { getPageWikitext, getSubpageTitles } = require('./client');
const {
  parseMatches,
  parseParticipants,
  parseStandings,
  parsePrizePoolSourcePages,
} = require('./parse-bracket');

// Subpages that never hold bracket data — skipping them saves 2s each and,
// more importantly, keeps us from hammering the API for nothing.
const NON_BRACKET_SUBPAGE = /\/(Statistics|Broadcast[ _]Talent|Streams|Country[ _]Representation|Player[ _]Statistics|Prize[ _]Pool|Format|Media|Gallery)$/i;

function urlToPageTitle(liquipediaUrl) {
  if (!liquipediaUrl) return null;
  const m = /liquipedia\.net\/fighters\/(.+)$/.exec(String(liquipediaUrl).trim());
  if (!m) return null;
  return decodeURIComponent(m[1]).replace(/_/g, ' ');
}

// The subpage name relative to the tournament, used as the set's PhaseName
// ("Capcom Cup/12/Third Phase" -> "Third Phase").
function phaseNameFor(basePageTitle, subPageTitle) {
  if (!subPageTitle) return null;
  if (subPageTitle === basePageTitle) return 'Main';
  const prefix = `${basePageTitle}/`;
  return subPageTitle.startsWith(prefix) ? subPageTitle.slice(prefix.length) : subPageTitle;
}

function normalizeName(name) {
  return String(name || '').trim().toLowerCase();
}

/**
 * @param {string} pageTitle  e.g. "Capcom Cup/12"
 * @param {{ maxSubpages?: number, excludePrefixes?: string[] }} options
 *   excludePrefixes: page titles that are SEPARATE tournaments in their own
 *   right and must not be folded into this one. Liquipedia nests a Last Chance
 *   Qualifier under the main event ("Esports World Cup/2026/T8/Last Chance
 *   Qualifier"), and `list=allpages&apprefix=` returns every descendant — so
 *   without this the main event swallows the qualifier's entire bracket.
 *   Caught in production: EWC/2026/T8 held 1,023 of its 1,091 sets from the
 *   LCQ's pages, all of which already existed under the LCQ's own record.
 * @returns assembled, DB-shaped preview + the stats a pilot run needs
 */
async function collectFromLiquipedia(pageTitle, options = {}) {
  const maxSubpages = options.maxSubpages == null ? 25 : options.maxSubpages;
  const excludePrefixes = options.excludePrefixes || [];

  const isOwnedByAnotherTournament = (title) =>
    excludePrefixes.some((p) => title === p || title.startsWith(`${p}/`));

  const result = {
    pageTitle,
    requests: 0,
    pagesScanned: [],
    pagesFailed: [],
    participants: [],
    standings: [],
    matches: [],
    error: null,
  };

  let mainWikitext;
  try {
    mainWikitext = await getPageWikitext(pageTitle);
    result.requests += 1;
  } catch (e) {
    result.error = `main page fetch failed: ${e.message}`;
    return result;
  }
  if (!mainWikitext) {
    result.error = 'main page has no wikitext (missing or renamed)';
    return result;
  }

  result.participants = parseParticipants(mainWikitext);
  result.standings = parseStandings(mainWikitext);

  // Matches occasionally sit inline on the main page for small events.
  parseMatches(mainWikitext).forEach((m) => {
    result.matches.push({ ...m, phase: 'Main', sourcePage: pageTitle });
  });
  result.pagesScanned.push(pageTitle);

  // Prefer the pages the prize pool names as its own sources, then fill in with
  // whatever else exists under the tournament.
  const prizePoolSources = parsePrizePoolSourcePages(mainWikitext);

  let subpages = [];
  try {
    subpages = await getSubpageTitles(pageTitle);
    result.requests += 1;
  } catch (e) {
    result.pagesFailed.push({ page: `${pageTitle}/*`, reason: `subpage listing failed: ${e.message}` });
  }

  const ordered = [...new Set([...prizePoolSources, ...subpages])]
    .filter((t) => t && t !== pageTitle && !NON_BRACKET_SUBPAGE.test(t))
    .filter((t) => !isOwnedByAnotherTournament(t))
    .slice(0, maxSubpages);

  result.excludedSubTournaments = [...new Set([...prizePoolSources, ...subpages])]
    .filter((t) => t && t !== pageTitle && isOwnedByAnotherTournament(t));

  for (const sub of ordered) {
    let wt;
    try {
      wt = await getPageWikitext(sub);
      result.requests += 1;
    } catch (e) {
      result.pagesFailed.push({ page: sub, reason: e.message });
      continue;
    }
    if (!wt) {
      result.pagesFailed.push({ page: sub, reason: 'no wikitext' });
      continue;
    }
    result.pagesScanned.push(sub);
    const phase = phaseNameFor(pageTitle, sub);
    parseMatches(wt).forEach((m) => {
      result.matches.push({ ...m, phase, sourcePage: sub });
    });
  }

  return result;
}

/**
 * Turns a crawl result into the exact rows we'd upsert, keyed by name rather
 * than by any start.gg id. Entrants are the union of the participant table and
 * everyone who actually appears in a bracket — brackets are the more reliable
 * source, since participant tables are often only filled in for qualified
 * players at invitationals.
 */
function toDbShape(collected) {
  const entrantByKey = new Map();

  const upsertEntrant = (opponent) => {
    if (!opponent || !opponent.name) return null;
    const key = normalizeName(opponent.name);
    if (!entrantByKey.has(key)) {
      entrantByKey.set(key, {
        key,
        RawName: opponent.name,
        Flag: opponent.flag || null,
        Team: opponent.team || null,
        Chars: opponent.chars || [],
        FromParticipantTable: false,
        FromBracket: false,
      });
    }
    const e = entrantByKey.get(key);
    if (!e.Team && opponent.team) e.Team = opponent.team;
    if (!e.Flag && opponent.flag) e.Flag = opponent.flag;
    if ((!e.Chars || !e.Chars.length) && opponent.chars && opponent.chars.length) e.Chars = opponent.chars;
    return e;
  };

  collected.participants.forEach((p) => {
    const e = upsertEntrant(p);
    if (e) e.FromParticipantTable = true;
  });

  const sets = [];
  collected.matches.forEach((m, index) => {
    const e1 = upsertEntrant(m.opponent1);
    const e2 = upsertEntrant(m.opponent2);
    if (e1) e1.FromBracket = true;
    if (e2) e2.FromBracket = true;

    sets.push({
      // Liquipedia has no set id — this is a stable, source-scoped key
      // (page + bracket slot + ordinal) that a schema change would store as
      // SourceKey once StartggSetId stops being required. See pilot notes.
      SourceKey: `${m.sourcePage}#${m.roundText || 'M'}#${index}`,
      PhaseName: m.phase || null,
      RoundText: m.roundText || null,
      Entrant1Key: e1 ? e1.key : null,
      Entrant2Key: e2 ? e2.key : null,
      Entrant1Score: m.score1,
      Entrant2Score: m.score2,
      WinnerEntrantKey: m.winner === 1 ? (e1 && e1.key) : m.winner === 2 ? (e2 && e2.key) : null,
      CompletedAt: m.date,
      GameCount: m.gameCount,
      BestOf: m.bestOf,
      Vod: m.vod || null,
    });
  });

  // A prize pool routinely lists more placements than the brackets we parsed
  // contain — qualifier and pool finishers whose matches live on pages outside
  // this tournament. Those named placements are real, so register them as
  // entrants too; otherwise the standings would be dropped for want of an
  // entrant row to point at.
  collected.standings.forEach((s) => {
    if (!s.name) return;
    upsertEntrant({ name: s.name, team: s.team, chars: s.chars, flag: null });
  });

  // Standings whose name Liquipedia resolves from subpages carry no name in
  // the wikitext — keep them flagged rather than dropping them, so a pilot can
  // report how much of the placement data is recoverable this way.
  const standings = collected.standings.map((s) => ({
    Placement: s.placement,
    PrizeAmount: s.prize,
    EntrantKey: s.name ? normalizeName(s.name) : null,
    RawName: s.name || null,
    NeedsBracketDerivation: !s.name,
  }));

  return {
    entrants: [...entrantByKey.values()],
    sets,
    standings,
  };
}

module.exports = { collectFromLiquipedia, toDbShape, urlToPageTitle, phaseNameFor };
