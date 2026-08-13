// Parses the raw wikitext of a Liquipedia tournament page into a normalized
// tournament object. Deliberately hand-rolled rather than a full wikitext
// parser — we only need the `{{Infobox league|...}}` block, which is a flat
// key=value template on every tournament page (verified against a live page,
// see TOURNAMENT_INGESTION_PLAN.md Section 3).

// Splits the inner content of a template on top-level `|` only — i.e. not
// inside a nested {{...}} or [[...]] — so values containing wikilinks or
// nested templates don't get split apart.
function splitTemplateParams(content) {
  const params = [];
  let current = '';
  let depth = 0;
  let i = 0;

  while (i < content.length) {
    const two = content.slice(i, i + 2);
    if (two === '{{' || two === '[[') {
      depth += 1;
      current += two;
      i += 2;
    } else if (two === '}}' || two === ']]') {
      depth = Math.max(0, depth - 1);
      current += two;
      i += 2;
    } else if (content[i] === '|' && depth === 0) {
      params.push(current);
      current = '';
      i += 1;
    } else {
      current += content[i];
      i += 1;
    }
  }
  params.push(current);
  return params;
}

// Finds `{{Infobox league ... }}` in wikitext and returns its raw inner
// content (everything after the template name, before the matching `}}`).
function extractInfoboxLeagueRaw(wikitext) {
  const startMatch = /\{\{\s*Infobox league/i.exec(wikitext);
  if (!startMatch) return null;

  const openIdx = startMatch.index;
  let i = openIdx + 2; // past the opening `{{`
  let depth = 1;

  while (i < wikitext.length && depth > 0) {
    const two = wikitext.slice(i, i + 2);
    if (two === '{{') {
      depth += 1;
      i += 2;
    } else if (two === '}}') {
      depth -= 1;
      i += 2;
    } else {
      i += 1;
    }
  }

  // wikitext[openIdx+2 .. i-2] is the full template content, minus the outer braces.
  const fullInner = wikitext.slice(openIdx + 2, i - 2);
  // Strip the leading "Infobox league" template name up to the first `|`.
  const firstPipe = fullInner.indexOf('|');
  if (firstPipe === -1) return '';
  return fullInner.slice(firstPipe + 1);
}

// Strips `<!-- ... -->` HTML comments. Wikitext editors routinely drop a
// bare comment line between params with no pipe before the next param (e.g.
// "|edate=2026-06-28\n\n<!-- Links -->\n|vod=") — without this, the comment
// tail ends up glued onto the preceding value (real bug found while testing
// against a live-fetched page: `edate` came back as "2026-06-28\n\n<!-- Links
// -->", which fails Date parsing and silently drops the end date).
function stripComments(text) {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

function parseInfoboxFields(wikitext) {
  const raw = extractInfoboxLeagueRaw(wikitext);
  if (raw == null) return null;

  const fields = {};
  splitTemplateParams(stripComments(raw)).forEach((param) => {
    const eqIdx = param.indexOf('=');
    if (eqIdx === -1) return; // positional param, not used by Infobox league
    const key = param.slice(0, eqIdx).trim().toLowerCase();
    const value = param.slice(eqIdx + 1).trim();
    if (key) fields[key] = value;
  });
  return fields;
}

function toDate(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function toNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(String(value).replace(/[^0-9.]/g, ''));
  return Number.isNaN(n) ? null : n;
}

function pageTitleToUrl(pageTitle) {
  return `https://liquipedia.net/fighters/${encodeURI(pageTitle.replace(/ /g, '_'))}`;
}

// Infobox league's `image=` field is a bare filename on Liquipedia's file
// system (e.g. "CEO 2025 allmode.png"), not a URL. `Special:FilePath/<name>`
// is MediaWiki's standard hotlink-safe redirect to the actual file — verified
// live (Aug 2026): Special:FilePath/CEO%202025%20allmode.png 302s to
// https://liquipedia.net/commons/images/2/27/CEO_2025_allmode.png. Building
// this needs no extra API call, so it's basically free to grab at parse time.
function imageFieldToUrl(rawImage) {
  if (!rawImage) return null;
  const filename = rawImage.trim().replace(/^File:/i, '').trim();
  if (!filename) return null;
  return `https://liquipedia.net/fighters/Special:FilePath/${encodeURIComponent(filename)}`;
}

// gameConfig: one entry from src/config/games.js
function normalizeTournamentPage(pageTitle, wikitext, gameConfig) {
  const fields = parseInfoboxFields(wikitext);
  if (!fields) return null;

  const location = [fields.city, fields.country].filter(Boolean).join(', ') || fields.location || null;

  // `startgg=` is the current field name, but older pages (2021-2022 era,
  // pre-rebrand) use the legacy `smashgg=` name instead — verified live on
  // Community Effort Orlando/2021/GGST, which has
  // `smashgg=tournament/ceo-2021-fighting-game-championships/event/guilty-
  // gear-strive` and no `startgg=` field at all. Missing this meant a 740-
  // entrant major fell through to fuzzy matching (and failed) during a real
  // run instead of resolving directly. Prefer `startgg` when both exist.
  const startggRef = (fields.startgg || fields.smashgg || '').trim() || null;

  // Same vintage of older pages also often use a single `date=` field
  // instead of separate `sdate=`/`edate=` for a same-day event — verified
  // live on Central Clash/2021/GGST (`date=2021-08-08`, no sdate/edate at
  // all). Without this fallback those tournaments got EventDate: null,
  // which broke the fuzzy-match date window entirely for them.
  const startDate = toDate(fields.sdate) || toDate(fields.date);
  const endDate = toDate(fields.edate) || startDate;

  return {
    Name: fields.name || pageTitle,
    LiquipediaUrl: pageTitleToUrl(pageTitle),
    LiquipediaPageTitle: pageTitle,
    LiquipediaStartggRef: startggRef,
    SourceGame: gameConfig.displayName,
    EventDate: startDate,
    EndDate: endDate,
    Location: location,
    PrizePool: toNumber(fields.prizepool),
    EntrantCount: toNumber(fields.player_number),
    Tier: toNumber(fields.liquipediatier),
    Image: imageFieldToUrl(fields.image),
  };
}

module.exports = { normalizeTournamentPage, parseInfoboxFields, splitTemplateParams, imageFieldToUrl };
