# tournament-ingestion-service

Discovers fighting-game tournaments on [liquipedia.net/fighters](https://liquipedia.net/fighters)
for 12 target games, matches each one to its start.gg tournament/event, and
pulls brackets/entrants/standings into the shared Fighters-Edge MongoDB. See
`../../TOURNAMENT_INGESTION_PLAN.md` at the repo root for the full design doc
this was built from.

## Setup

```bash
cd MicroServices/tournament-ingestion-service
npm install
cp .env.example .env   # already done for you — .env has real credentials, gitignored
```

`.env` needs:
- `DB_USERNAME` / `DB_PASSWORD` — same Mongo Atlas cluster as `Node-Fighters-Edge` (already copied over)
- `STARTGG_API_TOKEN` — start.gg developer token (already set)
- `LIQUIPEDIA_USER_AGENT` — descriptive UA required by Liquipedia's terms of use (already set)
- `CLOUDINARY_CLOUD_NAME` / `CLOUDINARY_API_KEY` / `CLOUDINARY_API_SECRET` — Liquipedia (and
  possibly start.gg) block hotlinked `<img>` embeds, so tournament images get downloaded
  server-side and re-uploaded to Cloudinary instead of linked directly (see
  `src/utils/mirror-image-to-cloudinary.js`). `CLOUDINARY_CLOUD_NAME` is already set to
  `shuzchef` (same account Vue-Fighters-Edge already uploads to) — you need to fill in
  `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET` yourself from
  https://console.cloudinary.com -> Settings -> API Keys before running discovery/matching
  or `npm run backfill-images -- --apply`. Without these set, image mirroring throws and
  that tournament's `Image` is just left unset for the pass (everything else still runs fine).

## Running

```bash
npm run discover   # Phase 1 only: list every discovered tournament, no start.gg calls, no db writes to sync fields beyond 'discovered'
npm start           # full pipeline: discovery -> start.gg matching -> bracket enrichment, then exits
npm run dev          # same as start, via nodemon (for local iteration)
```

`npm run discover` is the safe first thing to run — it only talks to Liquipedia,
prints every tournament found per game, and flags any game whose Liquipedia
category came back empty (a sign `src/config/games.js`'s `liquipediaTitle` is
wrong for that game and needs fixing before running the full pipeline).

### Running one game at a time

Both `npm run discover` and `npm start` accept game keys as extra args to
scope the run to a subset instead of all 12 — the recommended way to do your
first `npm start` runs, so you can check match/enrichment quality on one game
before spending start.gg's rate-limit budget on all of them:

```bash
node scripts/run-discovery.js guilty-gear-strive        # discovery only, one game
npm start -- guilty-gear-strive                          # full pipeline, one game
npm start -- guilty-gear-strive under-night-in-birth-2    # full pipeline, two games
```

(the `--` after `npm start` tells npm to forward the following args to the
script rather than treat them as npm's own flags — not needed when calling
`node src/app.js <key>` directly). Valid keys are the `key` field in
`src/config/games.js`: `marvel-tokon`, `avatar-legends`, `invincible-vs`,
`2xko`, `fatal-fury-cotw`, `tekken-8`, `under-night-in-birth-2`,
`granblue-fantasy-versus-rising`, `mortal-kombat-1`, `street-fighter-6`,
`guilty-gear-strive`, `dbfz`. An unknown key prints the valid list and exits
without doing anything.

Both entry points scope every phase to the selected games — including Phase 2
matching and Phase 3 bracket sync, which query the `Tournaments` collection
by `SourceGame` rather than blindly picking up everything with
`SyncStatus: 'discovered'`/`'matched'`, so a single-game run won't accidentally
touch tournaments discovered for other games in an earlier run.

**Expect this to be slow.** Liquipedia cannot be queried faster than 1
request/2s, and each tournament page needs its own request — a few hundred
tournaments across 12 games will take real wall-clock time (tens of minutes).
start.gg's 80 req/min cap adds similar time to Phase 2/3. Running one game at
a time keeps each individual run short even though the full 12-game backfill
is slow.

### Weekly run

`.github/workflows/weekly-update.yml` runs the full import every Monday, then
`ranking-service`'s season rankings update if the import succeeds. The
`schedule` environment secrets it needs are listed at the top of that file. It skips
itself until they are all set.

### Phase 3 automatically retries failed syncs

If `syncBracket()` throws partway through (rate limit, timeout, a flaky
GraphQL response — its three write steps aren't one atomic transaction, so a
tournament can end up with some entrants/sets written and some missing),
the tournament is left at `SyncStatus: 'error'` with `SyncError` set to the
failure message and `SyncErrorCount` incremented. Phase 3 picks up `'error'`
tournaments again on the *next* run (not the same run) alongside `'matched'`
ones — re-running `syncBracket()` is safe even on a partially-synced
tournament, since all three write steps are idempotent upserts keyed by
start.gg IDs, so a retry just fills in whatever didn't make it the first
time. This stops after `SYNC_MAX_RETRIES` consecutive failures (default 3,
see `.env.example`) so a tournament that's broken for good — e.g. its
start.gg event got deleted — doesn't eat rate-limit budget on every run
forever. Once a tournament gives up, the run summary calls it out
(`N gave up after 3 attempts — needs a manual look`); from there it needs the
same `npm run reset-sync` treatment as any other stuck tournament, described
below.

### Phase 3 waits until a tournament is over

A tournament is only marked `'synced'` once start.gg says the event is
completed, or 14 days after its end date if the organizer never closed it.
Until then its entrants are still pulled, but it stays `'matched'`, so every
run syncs it again. Tournaments marked `'synced'` before they were over are
picked up again automatically. Once an event is final, entrants who withdrew
beforehand are removed. The rules are in `src/startgg/completion.js`.

### Tournaments found by name

A page with no working start.gg link is matched by name and date. If the wiki
gives a player count, start.gg's has to be close to it too: at least 70% of the
larger number, or 40% when the names are nearly identical. Team events and final
stages may have fewer. Until sign-ups fill, an upcoming event can fail this; it
is tried again each run until 30 days after the event. The rule is
`countsDisagree` in `src/startgg/pick-event.js`, and links from the wiki don't
go through it.

### If you fix a matching bug after a run

`matchAllDiscovered()` looks for `SyncStatus: 'discovered'` tournaments, and for
`unmatched` ones until 30 days after the event, since the wiki often lists an
event before start.gg does. Once a tournament is `matched`, `synced`, `error`,
or `unmatched` for longer than that, Phase 2 won't touch it again on its own, even if the code that produced that status
was buggy. Two real matching bugs got found and fixed this way during initial
GGST testing (see `TOURNAMENT_INGESTION_PLAN.md` Phase 2 for details), so
after fixing anything in `src/liquipedia/normalize.js` or
`src/startgg/match-tournament.js`, reset before re-running:

```bash
npm run reset-sync -- guilty-gear-strive   # resets matched/unmatched/synced/error back to 'discovered'
npm start -- guilty-gear-strive             # re-runs discovery (refreshes fields) + a clean re-match
```

`npm run reset-unmatched` is the narrower version (only resets `unmatched`) —
use it instead of `reset-sync` if you're confident nothing already `matched`
was affected by whatever you just fixed.

Note: resetting doesn't delete previously-synced `tournament-entrants`/
`tournament-sets`/`tournament-standings` documents. A re-sync upserts by
`StartggEntrantId`/`StartggSetId`, so if a tournament was matched to the
*wrong* start.gg event before, re-syncing to the right one won't clean up the
old wrong rows (different IDs, so no collision) — spot-check
`tournament-entrants` for a given `TournamentId` after a re-match if you
suspect this happened.

## Liquipedia bracket recovery (experimental — dry run only)

Roughly 1,000 completed tournaments have zero entrants/sets/standings, almost
all of them `SyncStatus: 'unmatched'` — discovered from Liquipedia but never
matched to a start.gg event, so Phase 3 never ran. Only ~26 of them carry a
start.gg id or bracket link, so re-running the start.gg sync can't fix them.

Liquipedia itself has the data. Bracket/match templates live on **subpages**
(`Capcom Cup/12/Third Phase`), never the main tournament page:

```
{{Match|bestof=9 |date=... |opponent1={{SoloOpponent|Blaz|score=5}}
  |opponent2={{SoloOpponent|Chris Tatarian|score=1}}
  |map1={{Map |o1p1={{Chars|sagat}} |score1=2|score2=1|winner=1}} }}
```

- `src/liquipedia/parse-bracket.js` — parses matches, participant tables and
  prize-pool slots out of wikitext (hand-rolled brace matching, same approach
  as `normalize.js`).
- `src/liquipedia/fetch-liquipedia-bracket.js` — crawls a tournament page +
  its subpages and assembles DB-shaped entrants/sets/standings. Reads only.
- `scripts/liquipedia-bracket-pilot.js` — **dry run, writes nothing.**
  Measures the real recovery rate before anyone commits to this.

```bash
node scripts/liquipedia-bracket-pilot.js --page "Capcom Cup/12"  # one page, no DB
node scripts/liquipedia-bracket-pilot.js --limit 25              # sampled pilot
node scripts/liquipedia-bracket-pilot.js --tier 1 --limit 10     # majors only
```

### Writing it (schema migration required first)

`StartggSetId` / `StartggEntrantId` used to be `required` with blanket unique
indexes on `(TournamentId, StartggXId)`. A missing field indexes as null, so
once they became optional the *second* Liquipedia row for a tournament would
collide with the first. Both rules are now **partial**:

| index | scope |
|---|---|
| `(TournamentId, StartggXId)` where `StartggXId` exists | start.gg rows |
| `(TournamentId, Source, SourceKey)` where `SourceKey` exists | source-keyed rows |

This needs no backfill of the ~964k existing start.gg documents — they keep
their `StartggXId` and are simply excluded from the second index.

```bash
node scripts/migrate-source-keys.js            # dry run, prints the plan
node scripts/migrate-source-keys.js --commit   # creates new indexes, then drops the old
node scripts/liquipedia-backfill.js --limit 1                    # dry run
node scripts/liquipedia-backfill.js --tournament <id> --commit   # one, for real
node scripts/liquipedia-backfill.js --commit                     # all (~3h, serial)
```

`liquipedia-backfill.js` refuses to write if the pre-migration index is still
present. Upserts key on `(TournamentId, Source, SourceKey)`, so re-running a
tournament updates in place — verified idempotent. Rows are tagged
`Source: 'liquipedia'` and the tournament gets `SyncStatus: 'liquipedia-synced'`
(a distinct value, so provenance stays legible and the start.gg retry sweep
skips them).

### Known gap: top placements come back nameless

On pages that pass `tournamentN=` params to the prize pool, Liquipedia resolves
the placement names from the subpages via LPDB, so the inline `{{Opponent}}`
stubs have no name. In practice this hits **exactly the placements you care
about most** — on the first committed tournament, the recovered placement
distribution was `{17:8, 25:8, 33:16, 49:16}`: everything from 17th down, with
1st-16th missing because those are the auto-resolved ones.

Fixing this means deriving placement from bracket results (final winner = 1st,
etc.), which has to handle single-elim, double-elim and swiss separately.
Deliberately not guessed at — a wrong 1st place is worse than no 1st place.

## How it fits into the existing app

- Wire it into `daily-job.bat` (repo root) the same way `Channel Scrapper` and
  `player-cleanup-service` are already scheduled via Windows Task
  Scheduler — add a `cd` + `npm start` block for this service.
- It reads/writes the same MongoDB Atlas cluster/database as
  `Node-Fighters-Edge` (`Fighters-Edge` db, `cluster0.vdh52.mongodb.net`).
  `Tournaments`, `Games`, `Players` are the app's real collections — this
  service adds fields to them (see `models/*.js` comments) rather than
  duplicating them, plus three brand-new collections:
  `tournament-entrants`, `tournament-sets`, `tournament-standings`.
- It never creates new `Players` documents — entrants that don't confidently
  match an existing player are left with `PlayerId: null` and written to
  `logs/player_link_review_<timestamp>.json` for manual review (confirmed
  policy: flag and continue, never block a sync).
- Entrants are looked up once, when their bracket is imported. At the end of each
  run, unlinked ones are checked again for events with match videos, because the
  video import makes player pages later. Someone is linked only if a video shows
  them and their opponent from a set; anyone whose page is tied to a different
  start.gg account is held back. `node scripts/relink-from-videos.js` lists both
  without changing anything.
- Before December 2026 the import linked the closest name when none matched.
  `node scripts/unlink-wrong-players.js` lists the results that put on a page
  known to be someone else's, and removes them with `--apply`.
- New accounts are linked by name, so strangers with the same name can land on one
  page. Each run takes them off again when it is clear whose page it is and that
  they are someone else, and marks them (`NotPlayerId`) so they stay off.
  `node scripts/separate-shared-pages.js` lists them without changing anything.
- When two people share a page and the check above can't tell whose it is,
  `scripts/split-player-page.js` gives one of them a page of their own. You say
  which start.gg accounts stay and which move; it lists the changes, saves them
  with `--apply`, and can put them back with `--undo`.
- In mid-2026 a cleanup deleted about 1,700 players who were only in tournament
  videos. `node scripts/suggest-missing-players.js` works out who they were from
  the recordings' YouTube descriptions and the bracket times, and writes a list
  (`--check` measures how often it is right). `scripts/restore-missing-players.js`
  brings the sure ones back: it lists the changes, saves them with `--apply`, and
  takes them out again with `--undo`. Names that may be someone else are held.

## StartggPlayerId (used by ranking-service's season power ranking)

`tournament-entrants` now captures `StartggPlayerId` — start.gg's
account-level `Player.id`, queried via `participants { player { id } }` in
`fetch-bracket.js`'s entrants query. This is deliberately different from
`StartggParticipantId`: a `Participant` record is created fresh every time
someone registers for a tournament (even the same real person gets a new one
each time), so it's not usable as a cross-tournament identity; `Player.id`
is stable across a start.gg account's whole history. `MicroServices/ranking-service`'s
season power ranking uses this to credit an entrant who was never matched to
a Fighters-Edge `Players` document across multiple tournaments in a season,
instead of treating every appearance as a stranger — see that service's
`src/matching/entrant-identity.js`.

Every tournament synced before this field existed needs a one-time backfill
(this genuinely re-hits the start.gg API — the data was never fetched, not
just mis-stored):

```bash
npm run backfill-startgg-player-id                      # dry run — reports how many tournaments need it
npm run backfill-startgg-player-id -- --apply             # actually re-fetches + writes
npm run backfill-startgg-player-id -- --apply --limit=50  # cap this run's size; re-run to resume where it left off
```

## Verification status (as of this build)

- All files pass `node --check` (syntax) and `npm install` resolves cleanly.
- `src/liquipedia/normalize.js`'s wikitext parsing was unit-tested against a
  real page (`Evolution Championship Series/2026/IVS`) fetched live from
  Liquipedia during development — this caught and fixed a real bug where an
  HTML comment (`<!-- Links -->`) between infobox fields was leaking into the
  preceding field's value and silently breaking date parsing.
- All start.gg GraphQL query shapes were checked against the live
  developer.start.gg docs (videogame lookup, event-by-slug, tournaments-by-
  videogame, events-by-tournament, event-entrants, event-standings, sets-in-
  event). A few `Set` fields in `fetch-bracket.js`
  (`fullRoundText`, `winnerId`, `completedAt`, `displayScore`) are
  commonly-documented start.gg fields but weren't individually re-verified
  live — if the first real run throws a GraphQL "cannot query field" error on
  the sets query, check those specific field names in the
  [API Explorer](https://developer.start.gg/explorer).
- **Not tested end-to-end**: this sandbox's outbound network is restricted to
  an allowlist that doesn't include `api.start.gg`, `liquipedia.net`, or the
  MongoDB Atlas cluster from a raw Node process (only the sandbox's own
  fetch/browser tools could reach them, which aren't usable as generic HTTP
  clients for this code). The Mongo connection string and `DB_USERNAME`/
  `DB_PASSWORD` are copied byte-for-byte from `Node-Fighters-Edge/.env`,
  which is a known-working connection, but running `npm run discover` for
  real on your machine is the first true end-to-end test of this service.

## Open items (carried over from the plan doc)

- `src/config/games.js`: 6 of the 12 `liquipediaTitle` values are high-confidence
  but weren't individually re-checked live against Liquipedia (the other 6 —
  MARVEL Tōkon, Avatar Legends, Invincible VS, Granblue Fantasy Versus: Rising,
  Guilty Gear -STRIVE-, Under Night In-Birth II — were). `npm run discover`'s
  zero-result warning will surface any that are wrong.
- `startggVideogameId` is resolved automatically on first run and cached onto
  the `Games` collection — no manual step needed unless a game can't be
  confidently resolved (the run will log which ones need a manual look).
