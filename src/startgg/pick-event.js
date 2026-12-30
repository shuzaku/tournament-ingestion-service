// Chooses the start.gg event that a Liquipedia page is about, or none.
//
// Pages are often copied from last week's or another game's, and still carry
// that page's start.gg link. Trusting the link put Double K.O #3's results on
// #4, and Guilty Gear results on a Street Fighter 6 page. So an event has to
// be for the right game, at about the right time.
//
// Pure: no database or network.
const DAY = 86400000;
const NEAR = 4 * DAY; // time zones, and events that start a few days in
const WRONG_DATE = 62 * DAY; // the wiki's date can be off, if the player count proves the match

// Only "last chance", never a bare "qualifier": see isQualifierName's tests.
function isQualifierName(text) {
  return /last[\s_-]*chance|(^|[^a-z])lcq([^a-z]|$)/i.test(String(text || ''));
}

// 2 for "2v2", 3 for "3v3", else 1.
function teamSize(text) {
  const found = /(\d)\s*(?:v|vs|on)\s*\1(?!\d)/i.exec(String(text || ''));
  return found ? Number(found[1]) : 1;
}

// "Top 8" or "Finals": the end of a tournament whose earlier rounds are another
// event. It holds the real placements, so its smaller count is no mistake.
const isLastStage = (text) => /\btop\s*\d+\b|\bfinals?\b|\bplayoffs?\b/i.test(String(text || ''));

const isTeamEvent = (text) => teamSize(text) > 1 || /\b(teams?|crews?|duos?|trios?|doubles)\b/i.test(String(text || ''));

const key = (text) => String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

function daysOff(doc, event) {
  if (!doc.EventDate || !event.startAt) return 0;
  const start = new Date(doc.EventDate).getTime();
  const end = doc.EndDate ? Math.max(start, new Date(doc.EndDate).getTime()) : start;
  const at = event.startAt * 1000;
  return Math.max(0, start - at, at - end);
}

const sameCount = (doc, event) => Boolean(doc.EntrantCount) && doc.EntrantCount === event.numEntrants;

// Whether the player counts are too far apart for this to be the same event.
// Only for tournaments found by name: "Douyu Street Fighter 6 Invitational"
// (64 players) was close enough to "Street Fighter 6 Inferno" (31) in name and
// date. A nearly identical name is allowed a wider gap, because half the
// sign-ups for a free online qualifier can fail to show up.
const MIN_COUNT_RATIO = 0.7;
const MIN_COUNT_RATIO_SAME_NAME = 0.4;
const COUNT_SLACK = 4; // a few players is a big share of a small event
function countsDisagree(doc, event, sameName = false) {
  const least = sameName ? MIN_COUNT_RATIO_SAME_NAME : MIN_COUNT_RATIO;
  const wiki = doc.EntrantCount;
  const startgg = event.numEntrants;
  if (!wiki || !startgg) return false;
  if (Math.abs(wiki - startgg) <= COUNT_SLACK) return false;
  if (startgg > wiki) return wiki / startgg < least;
  // The wiki counts a team event's players and start.gg its teams, and a final
  // stage has only the players who reached it, so fewer is no mistake there.
  const page = `${doc.LiquipediaPageTitle || ''} ${doc.Name || ''}`;
  if (isTeamEvent(page) || isTeamEvent(event.name) || isLastStage(event.name)) return false;
  return startgg / wiki < least;
}

// Why this event can't be the one, or null. With strictDate, a matching player
// count doesn't excuse a wrong date: two weeks of a weekly can have the same.
function problemWith(doc, event, strictDate = false) {
  const off = daysOff(doc, event);
  if (off > NEAR && (strictDate || off > WRONG_DATE || !sameCount(doc, event))) return `it was ${Math.round(off / DAY)} days away`;
  // Some whole tournaments are a last chance qualifier without the page saying so.
  const proven = !strictDate && sameCount(doc, event);
  if (isQualifierName(event.name) && !isQualifierName(doc.LiquipediaPageTitle || doc.Name) && !proven) return 'it is a last chance qualifier';
  return null;
}

// For "…/LCQ/3", the event called "LCQ #3" when there is one.
function bestOf(doc, events) {
  const number = /\/(\d+)$/.exec(doc.LiquipediaPageTitle || '');
  const named = number && events.find((e) => new RegExp(`(^|\\D)0*${number[1]}$`).test(String(e.name).trim()));
  return named || events[0] || null;
}

/**
 * @param {object} doc tournament: Name, LiquipediaPageTitle, SourceGame, EventDate, EndDate, EntrantCount
 * @param {Array} events the start.gg tournament's events for the right game
 * @param {object} [linked] the event the page links to, if it links to one
 * @param {string|number} [videogameId] start.gg's id for the right game
 * @param {boolean} [strictDate] for tournaments found by name instead of by link: the date and player count must fit
 * @param {boolean} [sameName] when found by name, whether the two names are nearly identical
 * @returns {{ event: object|null, problem?: string }} problem says why the linked event was not used,
 *   or why nothing found by name was
 */
function pickEvent(doc, events, linked, videogameId, strictDate = false, sameName = false) {
  const size = teamSize(doc.LiquipediaPageTitle || doc.Name);
  // When the page links to an event, anything else needs the right date too.
  let fits = events.filter((e) => !problemWith(doc, e, strictDate || Boolean(linked)));
  if (strictDate) {
    const sized = fits.filter((e) => !countsDisagree(doc, e, sameName));
    if (fits.length > 0 && sized.length === 0) {
      return { event: null, problem: `it had ${fits[0].numEntrants} entrants, not ${doc.EntrantCount}` };
    }
    fits = sized;
  }
  if (fits.some((e) => teamSize(e.name) === size)) fits = fits.filter((e) => teamSize(e.name) === size);
  const counted = fits.filter((e) => sameCount(doc, e));

  let problem = null;
  if (linked) {
    problem = problemWith(doc, linked);
    const rightGame = !videogameId || !linked.videogame || Number(linked.videogame.id) === Number(videogameId);
    if (!problem && !rightGame) {
      // Some organisers file an event under an older game or "Other". Its name
      // and player count show that, and either will do when the tournament has
      // nothing under the right game.
      const named = key(linked.name).includes(key(doc.SourceGame));
      const counts = sameCount(doc, linked);
      if (!(named && counts) && !(events.length === 0 && (named || counts))) problem = `it is for ${linked.videogame.name}`;
    }
    if (!problem) {
      // East and West ladders on one page, for example. Team events are left
      // out because the wiki counts players and start.gg counts teams.
      const other = counted.length === 1 && Number(counted[0].id) !== Number(linked.id) ? counted[0] : null;
      if (other && size === 1 && doc.EntrantCount >= 8 && !sameCount(doc, linked) && teamSize(linked.name) === 1
        && !isLastStage(linked.name)) {
        return { event: other, problem: `it had ${linked.numEntrants} entrants, not ${doc.EntrantCount}` };
      }
      return { event: linked };
    }
  }

  if (counted.length > 0) return { event: bestOf(doc, counted), problem };
  return { event: bestOf(doc, fits), problem, unsure: fits.length > 1 };
}

module.exports = { pickEvent, problemWith, countsDisagree, isQualifierName, teamSize };
