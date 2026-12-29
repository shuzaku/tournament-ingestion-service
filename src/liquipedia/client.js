// Rate-limited client for liquipedia.net/fighters/api.php.
//
// Terms of use compliance (https://liquipedia.net/api-terms-of-use):
//  - 1 request/2s hard limit (enforced via rate-limiter.js)
//  - descriptive User-Agent with contact info (LIQUIPEDIA_USER_AGENT env var)
//  - gzip-capable client (axios decompresses automatically; we ask for it explicitly)
//  - cache/reuse results — this module caches identical requests for the life of
//    the process so a single pipeline run never issues the same request twice.
//
// Deliberately only ever calls `action=query` (categorymembers, revisions) —
// never `action=parse` (stricter 1 req/30s limit) and never `action=cargoquery`
// (not available on the public API — verified live, see TOURNAMENT_INGESTION_PLAN.md
// Section 3).
const axios = require('axios');
const { createLiquipediaRateLimiter } = require('../utils/rate-limiter');

const BASE_URL = 'https://liquipedia.net/fighters/api.php';
const limiter = createLiquipediaRateLimiter();
const cache = new Map();

function userAgent() {
  const ua = process.env.LIQUIPEDIA_USER_AGENT;
  if (!ua) {
    throw new Error(
      'LIQUIPEDIA_USER_AGENT must be set — Liquipedia requires a descriptive User-Agent ' +
      'with contact info on every request (see .env.example).'
    );
  }
  return ua;
}

function cacheKey(params) {
  return JSON.stringify(Object.keys(params).sort().map((k) => [k, params[k]]));
}

function retryBackoffMs(err, attempt) {
  const status = err.response && err.response.status;
  if (status === 429) {
    const retryAfter = err.response.headers && err.response.headers['retry-after'];
    const parsed = retryAfter != null ? Number(retryAfter) : NaN;
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.ceil(parsed * 1000);
    }
    // Liquipedia often needs a real cooldown after 429, not just the 2s steady rate.
    return Math.min(120000, 15000 * attempt);
  }
  if (status >= 500 && status < 600) {
    return 2000 * attempt;
  }
  return 2000 * attempt;
}

// Runs a single `action=query` request through the rate limiter, with
// in-process caching and retries with backoff on 429/5xx, timeouts and dropped
// connections.
async function apiQuery(params, { retries = 5 } = {}) {
  const key = cacheKey(params);
  if (cache.has(key)) return cache.get(key);

  const result = await limiter.schedule(async () => {
    let attempt = 0;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      try {
        const response = await axios.get(BASE_URL, {
          params: { format: 'json', ...params },
          headers: {
            'User-Agent': userAgent(),
            'Accept-Encoding': 'gzip',
          },
          decompress: true,
          timeout: 30000,
        });
        if (response.data && response.data.error) {
          throw new Error(`Liquipedia API error: ${response.data.error.info || response.data.error.code}`);
        }
        return response.data;
      } catch (err) {
        const status = err.response && err.response.status;
        attempt += 1;
        const retryable = status === 429 || (status >= 500 && status < 600) || Boolean(err.isAxiosError && !err.response);
        if (!retryable || attempt > retries) throw err;
        const backoffMs = retryBackoffMs(err, attempt);
        console.warn(
          `[liquipedia] request failed (status ${status || 'n/a'}, attempt ${attempt}), ` +
          `retrying in ${backoffMs}ms: ${err.message}`
        );
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    }
  });

  cache.set(key, result);
  return result;
}

// Pages through action=query&list=categorymembers, following cmcontinue.
async function getAllCategoryMembers(categoryTitle) {
  const titles = [];
  let cmcontinue;

  do {
    const params = {
      action: 'query',
      list: 'categorymembers',
      cmtitle: `Category:${categoryTitle}`,
      cmlimit: '500',
    };
    if (cmcontinue) params.cmcontinue = cmcontinue;

    const data = await apiQuery(params);
    const members = (data.query && data.query.categorymembers) || [];
    members.forEach((m) => titles.push(m.title));

    cmcontinue = data.continue && data.continue.cmcontinue;
  } while (cmcontinue);

  return titles;
}

// Lists every subpage of a tournament page (e.g. "Capcom Cup/12" ->
// "Capcom Cup/12/First Phase", ".../Third Phase", ...). Bracket and match data
// lives on these subpages, not on the main tournament page — verified live
// against Capcom Cup/12, Topanga Championship/7 and Tekken World Tour
// Finals/2025, all of which have zero {{Match}} templates on the main page.
// Still the cheap `action=query` tier.
async function getSubpageTitles(pageTitle) {
  const titles = [];
  let apcontinue;

  do {
    const params = {
      action: 'query',
      list: 'allpages',
      apprefix: `${pageTitle}/`,
      aplimit: '500',
    };
    if (apcontinue) params.apcontinue = apcontinue;

    const data = await apiQuery(params);
    const pages = (data.query && data.query.allpages) || [];
    pages.forEach((p) => titles.push(p.title));

    apcontinue = data.continue && data.continue.apcontinue;
  } while (apcontinue);

  return titles;
}

// Fetches raw wikitext for a page (not rendered HTML — stays on the cheap
// action=query tier rather than the resource-intensive action=parse).
async function getPageWikitext(pageTitle) {
  const data = await apiQuery({
    action: 'query',
    prop: 'revisions',
    rvprop: 'content',
    rvslots: 'main',
    titles: pageTitle,
  });

  const pages = data.query && data.query.pages;
  if (!pages) return null;

  const page = Object.values(pages)[0];
  if (!page || !page.revisions || !page.revisions[0]) return null;

  const slots = page.revisions[0].slots;
  return slots && slots.main && slots.main['*'] || null;
}

// Fetches the wikitext of many pages, `PAGES_PER_REQUEST` at a time (the API
// allows 50; fewer keeps the URL and the response a safe size). Reading pages
// one by one at 1 request per 2 seconds took the weekly import 2.5 hours.
//
// Yields [title, wikitext or null] in the order given, one batch at a time, so
// the caller can save as it goes. If a batch fails, its pages are read one by
// one instead; a page that still fails yields [title, null, error].
const PAGES_PER_REQUEST = 25;

async function getWikitextBatch(titles) {
  const params = {
    action: 'query',
    prop: 'revisions',
    rvprop: 'content',
    rvslots: 'main',
    titles: titles.join('|'),
  };
  const found = new Map();
  let more = {};
  // When the response would be too large, the API leaves out some pages'
  // content and says how to ask for the rest.
  for (let part = 0; more && part <= titles.length; part += 1) {
    const data = await apiQuery({ ...params, ...more });
    const query = data.query || {};
    Object.values(query.pages || {}).forEach((page) => {
      const slots = page.revisions && page.revisions[0] && page.revisions[0].slots;
      const text = slots && slots.main && slots.main['*'];
      if (text) found.set(page.title, text);
    });
    (query.normalized || []).forEach((n) => {
      if (found.has(n.to)) found.set(n.from, found.get(n.to));
    });
    more = data.continue;
  }
  return found;
}

async function* eachPageWikitext(titles) {
  for (let i = 0; i < titles.length; i += PAGES_PER_REQUEST) {
    const batch = titles.slice(i, i + PAGES_PER_REQUEST);
    let found = null;
    try {
      found = await getWikitextBatch(batch);
    } catch (err) {
      console.warn(`[liquipedia] could not read ${batch.length} pages together, reading them one by one: ${err.message}`);
    }
    for (const title of batch) {
      if (found) {
        yield [title, found.get(title) || null];
        continue;
      }
      let result;
      try {
        result = [title, await getPageWikitext(title)];
      } catch (err) {
        result = [title, null, err];
      }
      yield result;
    }
  }
}

// Finds out what became of pages that are no longer listed. Returns
//   moved:   Map of old title -> title it now redirects to
//   missing: Set of titles that no longer exist
// Redirects to one section of a page are left out: that page is about more
// than the old one was.
async function getPageMoves(titles) {
  const moved = new Map();
  const missing = new Set();
  for (let i = 0; i < titles.length; i += PAGES_PER_REQUEST) {
    const batch = titles.slice(i, i + PAGES_PER_REQUEST);
    const data = await apiQuery({ action: 'query', redirects: '1', titles: batch.join('|') });
    const query = data.query || {};
    const normalized = new Map((query.normalized || []).map((n) => [n.from, n.to]));
    const redirects = new Map((query.redirects || []).map((r) => [r.from, r]));
    const gone = new Set(Object.values(query.pages || {}).filter((p) => 'missing' in p).map((p) => p.title));
    batch.forEach((title) => {
      let now = normalized.get(title) || title;
      let section = false;
      for (let hop = 0; hop < 5 && redirects.has(now); hop += 1) {
        section = section || Boolean(redirects.get(now).tofragment);
        now = redirects.get(now).to;
      }
      if (gone.has(now)) missing.add(title);
      else if (now !== title && !section) moved.set(title, now);
    });
  }
  return { moved, missing };
}

module.exports = { getAllCategoryMembers, getPageWikitext, eachPageWikitext, getSubpageTitles, getPageMoves };
