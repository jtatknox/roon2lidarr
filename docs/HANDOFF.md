# Handoff: full rewrite of roon2lidarr

This document is the contract for the rewrite. Four agents work at the same time in the same folder.
Each agent writes only the files in its own work package (section 8). Read all of sections 1 to 7 first.

If this document and the old `index.js` disagree, this document is correct.
If this document is wrong or not clear, do not guess silently: follow the nearest rule and report it (section 9).

## 1. What the program does

The program is a Roon extension that runs continuously (usually in Docker on a home server).

1. It pairs with a Roon Core and reads the list of albums in the Roon library.
2. On the first complete scan it records all albums as the **baseline**. It never sends baseline albums to Lidarr.
3. On later scans, an album that is not in the state file is **new**.
4. For each new album it finds the MusicBrainz *release group*, then makes sure that Lidarr monitors that one album.
5. It retries albums that failed.

**The worst possible failure is a flood**: hundreds of wrong albums go to Lidarr and Lidarr downloads them.
When there is doubt, do nothing, write a log message, and try again later.

## 2. Defects in the old code that must not come back

| # | Defect |
|---|---|
| D1 | Three definitions of `addToLidarr`; the last one returned nothing, so successful albums were retried without end. |
| D2 | A first scan that stopped early left a partial baseline. The next scan saw 700 of 1,000 albums as new. |
| D3 | The matcher accepted a correct title **or** a correct artist. Both are mandatory. |
| D4 | When an artist was added, Lidarr monitored all albums of that artist. |
| D5 | Only the first artist credit was compared. On classical albums the first credit is the composer. |
| D6 | Roon errors are strings, not `Error` objects. `error.message.includes` stopped the process. |
| D7 | Retries ran only when a scan also found a new album. |
| D8 | MusicBrainz HTTP 503 was recorded as "album not found". |
| D9 | Each Roon reconnection added one more hourly timer, so scans ran at the same time. |
| D10 | A damaged state file caused a silent new baseline. State was saved only at the end of a scan. |
| D11 | Accents were deleted ("Lagrène" became "lagrne"), and Japanese text became an empty string. |
| D12 | The Docker volume hid `node_modules`. Unused dependencies had known vulnerabilities. |

## 3. Technical rules

- Node.js 22 or later, CommonJS (`require`), no build step, no TypeScript. Start each file with `'use strict';`.
- Runtime dependencies: only `node-roon-api` and `node-roon-api-browse`. No other package, also not for tests.
- Tests: `node:test` and `node:assert/strict`, in `test/*.test.js`. Run with `node --test`.
- Tests do not use the real network and do not sleep. Inject `sleep`, `now` and fake clients. Each test file finishes in less than 5 seconds.
- HTTP: use `globalThis.fetch`, and read it at call time (not at `require` time).
- Dependencies are injected through factory functions (`createX({...})`). No classes with hidden state at module level. A `require` of a module has no side effects.
- Errors: always throw `Error` objects. Set `err.code` (string) and `err.retryable` (boolean).
- No dead code, no duplicate functions, no commented-out code. Comments explain *why*, not *what*.
- Never write the Lidarr API key or the Roon token to a log or to an error message.

### Factory signatures (all agents use exactly these names)

```js
// src/config.js
loadConfig(env = process.env) -> config            // throws Error code 'CONFIG'
// src/logger.js
createLogger(level = 'info', sink = console) -> { debug, info, warn, error }   // each takes one string
// src/store.js
createStore({ dir, logger, readOnly = false, now = Date.now }) -> store        // section 5
// src/matcher.js  (pure functions)
normalize(s), albumKey({artist,title}), titleVariants(title), artistCandidates(artist),
selectReleaseGroup({artist,title}, releaseGroups) -> match | null              // section 6
// src/http.js
requestJson(url, { method='GET', headers={}, body, timeoutMs=30000 } = {}) -> { status, headers, data }
// src/musicbrainz.js
createMusicBrainz({ config, logger, sleep, now = Date.now }) -> { findReleaseGroup({artist,title}) -> match | null }
// src/lidarr.js
createLidarr({ config, logger, sleep }) -> { check(), ensureAlbum(releaseGroupId) }
// src/roon.js
createRoon({ config, logger, onPaired, onUnpaired }) -> { start(), stop(), isConnected(), listAlbums() }
// src/sync.js
createSync({ config, logger, store, roon, musicbrainz, lidarr, now = Date.now }) -> { runOnce() -> summary }
```

`sleep(ms)` returns a promise. Its default is `ms => new Promise(r => setTimeout(r, ms))`.

## 4. Configuration

`loadConfig` returns this frozen object. Keep the names and the defaults of the old variables, because existing users depend on them.

| Variable | Default | Config property |
|---|---|---|
| `LIDARR_API_KEY` | none, required | `lidarr.apiKey` |
| `LIDARR_URL` | `http://synology.local:8686` | `lidarr.url` (remove slashes at the end; keep a base path such as `/lidarr`) |
| `LIDARR_ROOT_FOLDER` | `/data/media/music` | `lidarr.rootFolder` |
| `LIDARR_QUALITY_PROFILE` | `1` | `lidarr.qualityProfileId` |
| `LIDARR_METADATA_PROFILE` | `1` | `lidarr.metadataProfileId` |
| `MUSICBRAINZ_URL` | `https://musicbrainz.org` | `musicbrainz.url` |
| `MUSICBRAINZ_CONTACT` | `https://github.com/jtatknox/roon2lidarr` | `musicbrainz.contact` |
| `DATA_DIR` | `./data` (absolute path in the result) | `dataDir` |
| `IMPORT_DIR` | the folder of `index.js` (absolute path in the result) | `importDir` |
| `SCAN_INTERVAL_HOURS` | `24` | `scanIntervalMs` |
| `RETRY_DAYS` | `7` | `notFoundRetryMs` |
| `MAX_NEW_ALBUMS` | `100` (`0` = no limit) | `maxNewAlbums` |
| `DRY_RUN` | `false` (`1`, `true`, `yes` = true; `0`, `false`, `no`, empty = false) | `dryRun` |
| `LOG_LEVEL` | `info` (`debug`, `info`, `warn`, `error`) | `logLevel` |

- An empty string is the same as "not set".
- A wrong value (not a number, a negative number, a URL that is not http or https, an unknown log level) is an error. Do not use a default silently.
- Collect all problems and report them in one error (`code: 'CONFIG'`). The message names each variable, but never the value of `LIDARR_API_KEY`.

## 5. State file (`src/store.js`)

File: `<dir>/album_cache.json`. Format version 2:

```json
{ "version": 2, "baselineComplete": true, "lastScanAt": "2026-01-01T00:00:00.000Z",
  "albums": { "<albumKey>": { "artist": "Ty Segall", "title": "Lemons", "status": "done",
    "releaseGroupId": "…", "firstSeenAt": "…", "lastAttemptAt": "…", "attempts": 1,
    "nextAttemptAt": null, "lastError": null } } }
```

Statuses: `baseline` (never process), `pending` (process when due), `not_found` (try again after `RETRY_DAYS`), `done` (never process again).
All times are ISO 8601 UTC strings, or `null`.

Store interface:

```js
await store.load()              // create the folder if necessary; ENOENT = empty state
await store.save()              // atomic: write a temporary file in the same folder, then rename. No-op if readOnly.
store.size                      // number of albums
store.baselineComplete          // boolean, read only
store.lastScanAt                // ISO string or null, read only
store.has(key)
store.get(key)                  // a copy of the entry, or undefined
store.setBaseline(albums)       // [{artist,title}] -> all 'baseline', baselineComplete = true
store.addPending(album)         // status 'pending', nextAttemptAt = now; no effect if the key exists
store.findRelated(album)        // key of an entry with an equal normalize(title) and at least one equal
                                // normalized artist part (split at "/"), or undefined
store.update(key, patch)        // merge the patch into an entry; throws if the key does not exist
store.setLastScan(ms)
store.due(nowMs)                // entries with status pending/not_found and nextAttemptAt <= now (null = due),
                                // oldest firstSeenAt first; each item is { key, ...entry }
```

- Concurrent `save()` calls must not damage the file: run them one after the other.
- If the file on the disk is not the file of the last load or save, `save()` throws `code: 'STATE_CHANGED'` and does not replace it. (Someone can add the version 1 list while the program waits for Roon.) A file that someone removed is not a problem.
- Invalid JSON or an unknown structure: throw `code: 'STATE_CORRUPT'` with the file path. **Do not change or replace the file. Do not start empty.** Other read errors (for example EACCES) also throw.

**Import.** Version 1 kept its list next to `index.js`, not in the data folder. `createStore({ dir, importDir, … })`: if `<dir>/album_cache.json` does not exist, read `<importDir>/album_cache.json`. If it is a version 1 list, migrate it as below; never change it. Conditions:
- No import if `<dir>/album_cache.v1.json` exists: the import is complete, and someone removed the state file to get a new baseline.
- Write the migrated list and the copy immediately at the load, also if `readOnly`: the user must see that the migration worked. An error in this write goes to the log and does not stop the program. All other saves stay a no-op if `readOnly`.
- At each start, the log shows the source of the list: `Migrated …`, `Album list: …` or `Found no album list: …`.
- If there is no list in either place, write a warning that names both paths.
- A damaged file throws `STATE_CORRUPT` with its path. A version 2 file is ignored with a warning.
- If the state file contains only baseline albums, and there is a version 1 list that was never imported, write a warning that tells the user which file to delete.

**Migration from version 1.** A file with no `version` has this form: `{ "albums": [["Artist|Title", {…}], …], "lastCacheDate": "Sun Oct 26 2025" }`.
Split each key at the first `|`. Write a copy of the original to `album_cache.v1.json` before the new list, and do not replace that copy if it exists.
Set `baselineComplete` to true if there is at least one album. Set `lastScanAt` to null. Then, in this order:

| Version 1 entry | Version 2 status |
|---|---|
| `initialCacheEntry: true` | `baseline` |
| `lidarrProcessed: true` and a `musicBrainzId` | `done` (keep the ID as `releaseGroupId`) |
| `lidarrProcessed: true` and no `musicBrainzId` | `not_found`, due immediately |
| all others | `pending`, due immediately, `releaseGroupId: null` (the old ID came from the weak matcher) |

If two old keys have the same new key, keep the first of: `baseline`, `done`, `pending`, `not_found`.

## 6. Matching (`src/matcher.js`)

**`normalize(s)`**: NFKD; delete only U+0300–U+036F; NFC; lower case; replace `ø→o æ→ae œ→oe ß→ss đ→d ł→l`; replace `&` with ` and `;
delete apostrophes (`'`, `’`, `‘`, `` ` ``); replace all other characters that are not `\p{L}` or `\p{N}` or `\p{M}` with a space; collapse spaces; trim.
If the result is empty (the band "!!!", the album "÷"), return the trimmed, lower-case input. `null` and `undefined` give `''`.

**`albumKey({artist,title})`**: split the artist at `/`, normalize each part, remove empty parts, sort, join with `;`, then `|`, then `normalize(title)`.
Thus "A / B" and "B/A" give the same key. A missing artist gives `unknown`.

**`titleVariants(title)`**: a list of unique strings, the best first:
1. the original title;
2. the title without an edition suffix. A suffix is a last `(…)` or `[…]` group, or a last ` - …` part. Remove more than one, one after the other;
3. if the title has the form `Prefix: Rest`, `Rest` of the strings above. This is the *composer variant*.

A suffix is removed **only** if it is an edition note: it contains the word deluxe, expanded, remaster, remastered, edition, anniversary, bonus, reissue, mono, stereo or soundtrack, or it is only a year (`[1957]`).
Do **not** remove live, remix, acoustic, demo, instrumental or "version": "1989 (Taylor's Version)" is a different album from "1989".

**`artistCandidates(artist)`**: a list of unique strings, the best first: the full string; the parts of a split at `/`; then each of those split at `, `, ` & `, ` and `, ` feat. `, ` ft. `, ` featuring `, ` with `.
"Earth, Wind & Fire" and "AC/DC" thus have the full name as the first candidate.

**`selectReleaseGroup(wanted, releaseGroups)`** receives the `release-groups` array of the MusicBrainz API:

```json
{ "id": "…", "title": "Goldberg Variations", "primary-type": "Album", "secondary-types": ["Live"],
  "first-release-date": "2000-09-01", "score": 100,
  "artist-credit": [ { "name": "Johann Sebastian Bach", "joinphrase": "; ", "artist": { "id": "…", "name": "Johann Sebastian Bach" } },
                     { "name": "Murray Perahia", "artist": { "id": "…", "name": "Murray Perahia" } } ] }
```

It accepts a release group only if **title and artist** both agree:

- **Artist**: a candidate is equal (after `normalize`) to the `name` or `artist.name` of **any** credit, or to the full credit text (all `name` and `joinphrase` values joined).
- **Title**: a title variant is equal to the release group title or to a non-composer variant of that title. A fuzzy title is permitted only for variants 1 and 2, only if both normalized titles have 8 characters or more, only if the Levenshtein similarity is 0.9 or more, only if all digits in both titles are identical ("Vol. 1" is not "Vol. 2"), and only with an artist from the full string or the `/` split.
- **Composer variant**: permitted only if the normalized prefix is a complete word or word group in one of the credits ("Bach" in "Johann Sebastian Bach").
- **Year suffix**: if a year-only suffix was removed from the wanted title for this match ("Ray Charles [1957]" → "Ray Charles"), the year of `first-release-date` must be equal, or differ by at most 1. If the date is missing or different, do not accept the group. (Real example: MusicBrainz also has an album "Ray Charles" from 1962.) A year suffix in the title of the release group has no such rule.
- Never use substring matches (`includes`) for titles or artists. Never match an empty string.
- Artist "Various Artists" matches only the credit "Various Artists".

Order of the accepted groups, the best first: exact title before fuzzy; lower title variant number; lower artist candidate number; the full release group title is equal before a title that is equal only without its edition suffix; primary type Album, then EP, then Single, then others; fewer secondary types; earlier `first-release-date` (missing = last); higher `score`.
Example: "Moanin'" by Art Blakey gives the 1958 album and not the 2010 compilation.

The result is `{ releaseGroupId, artistId, artistName, title, type, firstReleaseDate }` with `artistId` and `artistName` from the first credit. It must accept data with missing optional fields.

## 7. External systems: verified facts

These facts were tested with Lidarr 3.1.6 and the live MusicBrainz API. Do not use other endpoints or fields from memory.

### 7.1 HTTP (`src/http.js`)

`requestJson` sends JSON if `body` is set, and uses `AbortSignal.timeout`. An empty 2xx body gives `data: null`. It does not retry.
On failure it throws an `Error` with: `code` = `HTTP_STATUS`, `TIMEOUT`, `NETWORK` or `BAD_JSON`; `status`; `retryAfterMs` (from `Retry-After`, seconds or a date; otherwise null); `data` (parsed error body if it is JSON); `retryable` = true for TIMEOUT, NETWORK, BAD_JSON on a 2xx, 408, 429 and 5xx.
The message contains the method, the host, the path without the query, the status, and at most 200 characters of the body. A non-JSON error body (an HTML proxy page) must still give `HTTP_STATUS`.

### 7.2 MusicBrainz (`src/musicbrainz.js`)

- `GET {url}/ws/2/release-group?query=<encoded>&fmt=json&limit=25`. The answer has a `release-groups` array.
- `User-Agent: roon2lidarr/<version from package.json> ( <config.musicbrainz.contact> )` is mandatory.
- At most one request starts each 1,100 ms, across all calls, retries included.
- **HTTP 503 is very common** (more than 80 % of requests on a busy day), also for clients that obey the limit: `{"error": "The MusicBrainz web server is currently busy. …"}` with `Retry-After: 1`. Retry each retryable error, at most 15 attempts for each query. Wait `max(retryAfterMs, min(1100 × 1.3^n, 10000))`. After the last attempt, throw `code: 'MUSICBRAINZ_UNAVAILABLE'`, `retryable: true`. **Never return null for an error.** Null means only "MusicBrainz answered, and there is no safe match".
- An error that is not retryable (for example 400) is thrown immediately.
- Queries, in this order, until `selectReleaseGroup` returns a match. Unique queries only, at most 6 for each album:
  1. `releasegroup:"<title>" AND artist:"<artist>"`. First the original title with the full artist. Then, for each artist (the full artist if it has no `/`, otherwise the parts of the `/` split; after these the other candidates), the title without edition suffixes, and then the composer variant of that title. Thus "Bach: Goldberg Variations (Remastered)" by "Murray Perahia / Johann Sebastian Bach" searches "Goldberg Variations" with "Murray Perahia";
  2. the last query is a loose query: `releasegroup:(<words>) AND artist:(<words>)` with the words of the normalized last non-composer title variant and of the normalized full artist. This finds "James Brown & His Famous Flames" as "James Brown".
- In a quoted phrase, escape only `\` and `"`. In the loose query, use only normalized words, in lower case, so that `AND`, `OR` and `NOT` are not operators.
- Real examples: `"Bach: Goldberg Variations"` gives 0 hits, but `"Goldberg Variations"` with artist "Murray Perahia" gives the correct album with the credits *Johann Sebastian Bach*, *Murray Perahia*.

### 7.3 Lidarr (`src/lidarr.js`)

Base: `{config.lidarr.url}/api/v1`. Header `X-Api-Key`. Enum values are camelCase strings.

**`check()`** throws if Lidarr cannot be used, and otherwise returns `{ version }`:
1. `GET /system/status` → `{ "version": "3.1.6.5079", … }`. A wrong key gives 401 with an empty body: throw `code: 'LIDARR_CONFIG'`, not retryable.
2. `GET /rootfolder` → `[{ "path": "/music", … }]`, `GET /qualityprofile` and `GET /metadataprofile` → `[{ "id": 1, "name": "Any" }]`. If the configured value is not in the list, throw `code: 'LIDARR_CONFIG'`, not retryable, with a message that lists the available values. Ignore a slash at the end of a path.

**`ensureAlbum(releaseGroupId)`** returns `{ action, title, artistName }`. It is idempotent.

1. `GET /album?foreignAlbumId=<id>` → an array with 0 or 1 album: `{ "id": 27, "title": "…", "monitored": false, "statistics": { "trackFileCount": 0, … } }`. `statistics` can be missing.
   - `trackFileCount > 0` → action `has_files`. No write.
   - `monitored: true` → action `already_monitored`. No write and no search, because Lidarr already does that work.
   - otherwise → `POST /command` with `{ "name": "AlbumSearch", "albumIds": [27] }`, then `PUT /album/monitor` with `{ "albumIds": [27], "monitored": true }` (gives 202) → action `monitored`. The search is first, because an album that is monitored but was never searched looks complete to the next run. Lidarr permits a search for an album that is not monitored.
2. If the array is empty: `GET /album/lookup?term=lidarr:<id>` → an array with 0 or 1 album object. Empty → action `unknown`. No write.
3. `POST /album` with the **complete lookup object** and these changes:
   - `monitored: true`, `addOptions: { "searchForNewAlbum": true }`;
   - if `artist.id` is missing or 0 (new artist): `artist.monitored = true`, `artist.monitorNewItems = 'none'`, `artist.qualityProfileId`, `artist.metadataProfileId`, `artist.rootFolderPath` from the config, and **delete `artist.addOptions`**;
   - if `artist.id` is set (existing artist): do not change the artist object.
   - Result 201 → action `added`.
   - Result 400 with `errorCode: "AlbumExistsValidator"` in the error array → start again one time at step 1.

Why these values: `monitorNewItems: 'none'` prevents D4 (tested: 1 of 26 albums monitored, and not 26). Do not send `addOptions.monitor: 'none'` for the artist, because Lidarr then sets the full artist to not monitored. Do not send `RefreshArtist` and do not wait: Lidarr refreshes the artist and starts the search itself.

- Retry only `GET` requests: 3 attempts, only if `retryable`, wait 1 s then 2 s. Never retry `POST` or `PUT`; the next run starts again at step 1.
- Timeouts: 30 s, but 120 s for `/album/lookup` and `POST /album`.
- `config.dryRun`: do all `GET` requests, but no `POST` or `PUT`. Return the action that the program would do, with `dryRun: true`.

### 7.4 Roon (`src/roon.js`)

- `new RoonApi({ extension_id: 'com.github.jtatknox.roon2lidarr', display_name: 'Roon to Lidarr', display_version, publisher: 'jtatknox', email: 'none@example.com', website: 'https://github.com/jtatknox/roon2lidarr', log_level: 'none', core_paired, core_unpaired, get_persisted_state, set_persisted_state })`. `log_level: 'none'` is mandatory: the library otherwise writes its messages, token included, to the log.
- `get_persisted_state()` and `set_persisted_state(obj)` are synchronous. Store the object in `<dataDir>/roon-state.json`, atomically, with mode `0600`. A missing file gives `{}`. A damaged file gives `{}` and a warning (the user then pairs again).
- `init_services({ required_services: [RoonApiBrowse] })`, then `start_discovery()`. `stop()` calls `stop_discovery()` and `disconnect_all()`.
- `core_paired(core)` runs on **each** reconnection. The service is `core.services.RoonApiBrowse`.
- Callbacks are `(err, body)`. `err` is `false` or a **string** such as `'NetworkError'`. When the connection is lost, open requests end with `'NetworkError'`, usually after `core_unpaired`.
- Change each such string to an `Error` with `code: 'ROON'` and `retryable: true`. Each request has a 30 s timeout, and its timer is always cleared. A late callback has no effect.

**`listAlbums()`** uses this navigation, which is proven in production. Do not replace it with the `albums` hierarchy, because that is not tested:
1. `browse({ hierarchy: 'browse', pop_all: true })` → `{ action: 'list', list: { level, count } }`.
2. `load({ hierarchy: 'browse', level, offset, count: 100 })` → `{ items: [{ title, subtitle, item_key, hint }], offset, list }`. Find the item whose title contains "library" (no case).
3. `browse({ hierarchy: 'browse', item_key })`, load, find the item with the title "Albums", and browse it.
4. Load all pages until `offset >= count`. An album item has `title` = album title and `subtitle` = artist.

It returns the complete list `[{ artist, title }]`, or it throws. **It never returns a partial list.** If a page is empty before the end, or the total number of items is not equal to `count`, throw. If the core changes or disconnects during the scan, throw.
An item with no title is counted, but it is not in the result. If not connected, throw.

### 7.5 Synchronization (`src/sync.js`)

`runOnce()` does one cycle and **never rejects**. If a cycle is in progress, it returns immediately with `{ skipped: true }`.

**Part 1, scan.** Only if `roon.isConnected()` and (`lastScanAt` is null, or `lastScanAt + scanIntervalMs <= now`):
- An error in the scan: log it, do not change the state, continue with part 2. The next cycle tries again.
- Zero albums: treat this as an error (Roon is possibly not ready).
- No baseline yet: `setBaseline(albums)`, `setLastScan`, save.
- Otherwise find the new albums by key. An album for which `store.findRelated` finds an entry is **not** new: Roon sometimes changes the artist credit of a known album ("A" to "A / B"). Log it at level debug and do not add it. If the number of new albums is more than `maxNewAlbums` (and `maxNewAlbums` is not 0): log an error that names `MAX_NEW_ALBUMS`, add none of them, and do not set `lastScanAt`. Otherwise `addPending` for each, `setLastScan`, save.

**Pairing during a cycle.** Roon can pair while part 2 runs, and the cycle for that pairing is skipped. Thus, if the cycle did not try a scan in part 1, and a scan is due at the end of part 2, do part 1 and part 2 one more time in the same cycle.

**Part 2, processing.** This part runs in each cycle, also without a scan and without a Roon connection (D7):
- No due albums → stop. Do not call Lidarr.
- `lidarr.check()` fails → log one clear error, do not change any entry, stop.
- For each due album, one after the other: `findReleaseGroup`, then `ensureAlbum`, then update the entry, then **save**.

| Result | Entry |
|---|---|
| no match | `not_found`, `nextAttemptAt = now + notFoundRetryMs` |
| action `unknown` | `not_found`, the same; keep `releaseGroupId` |
| action `added`, `monitored`, `already_monitored`, `has_files` | `done`, `releaseGroupId`, `nextAttemptAt: null`, `lastError: null` |
| error | `pending`, `lastError` = message, `nextAttemptAt = now + min(2^(attempts-1) hours, 24 hours)` |

- Each processed album increases `attempts` by 1 and sets `lastAttemptAt`. Use the time after the work, not the start time of the cycle.
- After an error with `retryable: true` from Lidarr, stop the cycle: Lidarr is not available. After 3 retryable MusicBrainz errors in sequence, stop the cycle.
- An error for one album never prevents the processing of the next album in other cases.
- Summary: `{ skipped: false, scanned, newAlbums, processed, done, notFound, failed }`.

### 7.6 Entry point (`index.js`)

- Export `main({ env = process.env } = {})`. Run it only if `require.main === module`.
- `loadConfig` fails or the state file is damaged → one clear message on stderr, exit code 1, no stack trace.
- Create the store with `readOnly: config.dryRun`, load it, create the clients, start Roon.
- At start, call `lidarr.check()` one time and log the result (the version, or a clear error). An error does not stop the program. Do not delay the start of Roon for this check. The baseline scan does not use Lidarr, so without this check the user finds a wrong setting only days later.
- Run a cycle when Roon pairs, one time at start if the baseline is complete, and each 60 minutes. Create **exactly one** `setInterval` in the life of the process (D9).
- `SIGINT` and `SIGTERM`: clear the timer, stop Roon, exit with code 0 in less than 2 seconds. The state is safe because of the save after each album.
- In dry-run mode, log one clear line at start.
- Log messages must let the user understand each decision: which album, which MusicBrainz result (title, artist, type, year, URL `https://musicbrainz.org/release-group/<id>`), which Lidarr action.

## 8. Work packages

Do not write or change files of another package. Do not delete the old `index.js` functions "for later"; package C replaces the file completely.

| Package | Files |
|---|---|
| **A, core** | `src/config.js`, `src/logger.js`, `src/store.js`, `src/matcher.js`, `test/config.test.js`, `test/logger.test.js`, `test/store.test.js`, `test/matcher.test.js` |
| **B, clients** | `src/http.js`, `src/musicbrainz.js`, `src/lidarr.js`, `test/http.test.js`, `test/musicbrainz.test.js`, `test/lidarr.test.js` |
| **C, application** | `src/roon.js`, `src/sync.js`, `index.js`, `test/roon.test.js`, `test/sync.test.js`, `test/index.test.js` |
| **D, packaging** | `package.json`, `package-lock.json`, `Dockerfile`, `compose.yaml`, `.gitignore`, `.dockerignore`, `.env.example`, `README.md` |

Packages A to C are written at the same time, so a `require` of another package can fail while you work. Test with fakes that obey this contract. Package C can use the real `src/store.js` and `src/matcher.js` in its tests if they exist when it finishes.

### Package D details

- `package.json`: `name`, `version` `2.0.0`, `private: true`, `description`, `license` (see `LICENSE`), `main`, `engines.node` `>=22`, scripts `start` and `test`. Pin the two Roon packages to the commits in the current `package-lock.json`. Remove `express`, `cors` and `node-roon-api-settings`. Make a new lock file with npm. `npm audit` must show 0 vulnerabilities.
- `Dockerfile`: `node:24-alpine`; `npm ci --omit=dev`; copy only `index.js`, `package.json` and `src`; `ENV NODE_ENV=production DATA_DIR=/data`; `VOLUME /data`; run as the user `node` by default, and `/data` must be writable for that user; no `EXPOSE`; exec form of `CMD`.
- `compose.yaml`: no `version`; service `roon2lidarr`; `build: .`; `network_mode: host` with a comment that explains why (Roon discovery uses multicast); `restart: unless-stopped`; `./index.js` and `./src` read-only over the code of the image, so that an old image never runs old code; `./data:/data`, so that the user can see and replace the files; `.:/project:ro` with `IMPORT_DIR: /project` for the version 1 list; `user: root`, because a NAS often lets only root use the files in a shared folder; the variables come from `.env` with `env_file`.
- `.gitignore` and `.dockerignore`: `node_modules`, `data/`, `.env`, `config.json`, `album_cache*.json`, `roon-state.json`; the Docker file also `.git`, `test`, `docs`.
- `README.md`: write short, simple sentences in the active voice. Sections: purpose; how it works (say clearly that baseline albums are **not** sent to Lidarr); installation with Docker and without Docker; how to authorize the extension in Roon (Settings → Extensions); all variables from section 4; first test with `DRY_RUN=true`; the `MAX_NEW_ALBUMS` protection; **upgrade from version 1** (the program finds the old list itself, but the user must make sure that `git pull` did not remove it; remove the old "Roon-Lidarr Integration" extension in Roon and authorize the new one, because the old token was public); problem solving; development (`npm test`).

## 9. Report

At the end, report in this form, in 25 lines or less:
1. the files that you wrote;
2. the exact test command and its last lines of output;
3. each place where you did something different from this document, and why;
4. each place where this document is wrong or not clear;
5. what you did not test.

Do not commit and do not push. Do not claim a result that you did not see.
