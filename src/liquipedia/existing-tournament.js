// Decides whether a wiki page the import has not seen before is really a
// tournament that is already saved, so it is updated instead of added again.
//
// Discovery used to recognise a tournament only by its exact page title. That
// added a second copy whenever Liquipedia renamed a page ("Fighter Fest/Season
// 4/GGST" -> "Fighter Fest/4/GGST"), and whenever the tournament had first been
// made on the site without a wiki page (from a list of clips, for example).
//
// Everything here only reads. When it is not clear which saved tournament a
// page belongs to, the page is treated as new.
const stringSimilarity = require('string-similarity');

const DAY = 86400000;
const SAME_DAY = 1.5 * DAY; // time zones can move a date by one day
const RENAME_WINDOW = 60 * DAY; // a renamed event may also have been postponed

const key = (text) => String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const refKey = (ref) => String(ref || '').trim().toLowerCase()
  .replace(/^https?:\/\/(www\.)?(start|smash)\.gg\//, '').replace(/\/+$/, '');

// "Galaxian Explosion Espot Bi-Monthly/40/Tokon" and "Galaxian Explosion/
// Bi-Monthly/40/Tokon": the same ending, and nearly the same all the way.
const ending = (title) => title.toLowerCase().split('/').slice(-2).join('/');
const TITLE_THRESHOLD = 0.8;
const similarTitle = (a, b) => ending(a) === ending(b) &&
  stringSimilarity.compareTwoStrings(key(a), key(b)) >= TITLE_THRESHOLD;

// How far apart two dates are, or null when either is unknown.
function gap(a, b) {
  if (!a || !b) return null;
  return Math.abs(new Date(a).getTime() - new Date(b).getTime());
}
const sameDay = (a, b) => gap(a, b) != null && gap(a, b) <= SAME_DAY;

// page: normalized page. saved: tournaments of this game that have a page title.
// unlinked: tournaments of this game that have none.
// moved: Map old title -> title it redirects to. missing: Set of deleted titles.
// Returns { doc, reason } or null.
function findExisting(page, { saved, unlinked, moved, missing }) {
  const title = page.LiquipediaPageTitle;

  const renamed = saved.filter((doc) => {
    if (moved.get(doc.LiquipediaPageTitle) !== title) return false;
    const days = gap(doc.EventDate, page.EventDate);
    return days == null || days <= RENAME_WINDOW;
  });
  if (renamed.length > 0) {
    // More than one means the page already had copies. Use the closest date,
    // then the oldest copy, rather than add yet another.
    const order = (doc) => {
      const days = gap(doc.EventDate, page.EventDate);
      return days == null ? RENAME_WINDOW : days;
    };
    renamed.sort((a, b) => order(a) - order(b) || String(a._id).localeCompare(String(b._id)));
    return { doc: renamed[0], reason: 'renamed page' };
  }

  const only = (list, reason) => (list.length === 1 ? { doc: list[0], reason } : null);

  const sameTitle = saved.filter((doc) =>
    doc.LiquipediaPageTitle.toLowerCase() === title.toLowerCase() && sameDay(doc.EventDate, page.EventDate));
  if (sameTitle.length > 0) return only(sameTitle, 'same title in other capitals');

  // A page can also be moved without leaving a redirect behind.
  const gone = saved.filter((doc) =>
    missing.has(doc.LiquipediaPageTitle) && sameDay(doc.EventDate, page.EventDate));
  const ref = refKey(page.LiquipediaStartggRef);
  const sameEvent = ref ? gone.filter((doc) => refKey(doc.LiquipediaStartggRef) === ref) : [];
  if (sameEvent.length > 0) return only(sameEvent, 'old page is gone, same start.gg event');
  // The start.gg link may have been added or corrected at the same time.
  const sameEnding = gone.filter((doc) => similarTitle(doc.LiquipediaPageTitle, title));
  if (sameEnding.length > 0) return only(sameEnding, 'old page is gone, similar title and same day');

  const name = key(page.Name);
  return name ? only(
    unlinked.filter((doc) => key(doc.Name) === name && sameDay(doc.EventDate, page.EventDate)),
    'had no wiki page yet'
  ) : null;
}

module.exports = { findExisting };
