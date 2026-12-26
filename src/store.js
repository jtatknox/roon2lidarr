'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { albumKey, normalize } = require('./matcher');

const FILE_NAME = 'album_cache.json';
const BACKUP_NAME = 'album_cache.v1.json';

// The order is the precedence when two version 1 keys collapse into one.
const STATUSES = ['baseline', 'done', 'pending', 'not_found'];
const TIME_FIELDS = ['firstSeenAt', 'lastAttemptAt', 'nextAttemptAt'];

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  err.retryable = false;
  return err;
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isTime = (value) => value === null || (typeof value === 'string' && !Number.isNaN(Date.parse(value)));
const isText = (value) => value === null || typeof value === 'string';
const toIso = (ms) => new Date(ms).toISOString();

function newEntry(album, status, firstSeenAt) {
  return {
    artist: String(album.artist ?? ''),
    title: String(album.title ?? ''),
    status,
    releaseGroupId: null,
    firstSeenAt,
    lastAttemptAt: null,
    attempts: 0,
    nextAttemptAt: null,
    lastError: null,
  };
}

// Returns a complete entry, or null if a field that drives decisions is unusable.
function checkEntry(raw) {
  if (!isObject(raw) || typeof raw.artist !== 'string' || typeof raw.title !== 'string') return null;
  if (!STATUSES.includes(raw.status)) return null;
  const entry = { ...raw };
  for (const field of TIME_FIELDS) {
    entry[field] = raw[field] ?? null;
    if (!isTime(entry[field])) return null;
  }
  entry.releaseGroupId = raw.releaseGroupId ?? null;
  entry.lastError = raw.lastError ?? null;
  entry.attempts = raw.attempts ?? 0;
  if (!isText(entry.releaseGroupId) || !isText(entry.lastError)) return null;
  if (!Number.isInteger(entry.attempts) || entry.attempts < 0) return null;
  return entry;
}

function parseVersion2(data) {
  const lastScanAt = data.lastScanAt ?? null;
  if (typeof data.baselineComplete !== 'boolean' || !isTime(lastScanAt) || !isObject(data.albums)) return null;
  const albums = new Map();
  for (const [key, raw] of Object.entries(data.albums)) {
    const entry = checkEntry(raw);
    if (!entry) return null;
    albums.set(key, entry);
  }
  return { albums, baselineComplete: data.baselineComplete, lastScanAt };
}

function migrateEntry(album, old, nowIso) {
  const dated = (value) => (typeof value === 'string' && isTime(value) ? value : null);
  const entry = newEntry(album, 'pending', dated(old.dateFound) ?? nowIso);
  entry.lastAttemptAt = dated(old.lastRetry);
  const id = typeof old.musicBrainzId === 'string' && old.musicBrainzId ? old.musicBrainzId : null;

  if (old.initialCacheEntry === true) {
    entry.status = 'baseline';
  } else if (old.lidarrProcessed === true && id) {
    entry.status = 'done';
    entry.releaseGroupId = id;
  } else {
    // An unprocessed entry drops its old ID: it came from the weak version 1 matcher.
    if (old.lidarrProcessed === true) entry.status = 'not_found';
    entry.nextAttemptAt = nowIso;
  }
  return entry;
}

function migrateVersion1(data, nowIso) {
  if (!Array.isArray(data.albums)) return null;
  const albums = new Map();
  for (const pair of data.albums) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !isObject(pair[1])) return null;
    const [oldKey, old] = pair;
    const split = oldKey.indexOf('|');
    if (split === -1) return null;
    const album = { artist: oldKey.slice(0, split), title: oldKey.slice(split + 1) };
    const key = albumKey(album);
    const entry = migrateEntry(album, old, nowIso);
    const kept = albums.get(key);
    if (!kept || STATUSES.indexOf(entry.status) < STATUSES.indexOf(kept.status)) albums.set(key, entry);
  }
  return { albums, baselineComplete: albums.size > 0, lastScanAt: null };
}

const artistParts = (artist) => String(artist ?? '').split('/').map(normalize).filter(Boolean);

// Temporary file plus rename, so that a crash never leaves a half-written file.
async function writeAtomic(file, content) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    const handle = await fs.open(temporary, 'w');
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, file);
  } catch (err) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    err.retryable = false;
    throw err;
  }
}

const exists = (file) => fs.access(file).then(() => true, () => false);

async function readIfPresent(file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function createStore({ dir, importDir = null, logger, readOnly = false, now = Date.now }) {
  const file = path.join(dir, FILE_NAME);
  // The place of the version 1 list, or null if it is the state file itself.
  const importFile = importDir && path.resolve(importDir) !== path.resolve(dir)
    ? path.join(importDir, FILE_NAME)
    : null;
  const backupFile = path.join(dir, BACKUP_NAME);
  let albums = new Map();
  let baselineComplete = false;
  let lastScanAt = null;
  let version1Original = null;
  // The file content after the last load or save, so that a file from someone else is not overwritten.
  let onDisk = null;
  let loadFailed = false;
  let queue = Promise.resolve();
  // Normalized title -> key -> normalized artist parts, so that findRelated does not rescan all entries.
  let titles = new Map();

  function index(key, entry) {
    const title = normalize(entry.title);
    if (!title) return;
    if (!titles.has(title)) titles.set(title, new Map());
    titles.get(title).set(key, new Set(artistParts(entry.artist)));
  }

  function put(key, entry) {
    const previous = albums.get(key);
    if (previous) titles.get(normalize(previous.title))?.delete(key);
    albums.set(key, entry);
    index(key, entry);
  }

  function parse(content, source) {
    let data;
    try {
      data = JSON.parse(content);
    } catch {
      throw fail('STATE_CORRUPT', `State file is not valid JSON, repair or remove it: ${source}`);
    }

    const isVersion1 = isObject(data) && data.version === undefined;
    let state = null;
    if (isVersion1) state = migrateVersion1(data, toIso(now()));
    else if (isObject(data) && data.version === 2) state = parseVersion2(data);
    if (!state) {
      throw fail('STATE_CORRUPT', `State file has an unknown structure, repair or remove it: ${source}`);
    }
    return { state, source, original: isVersion1 ? content : null };
  }

  async function read() {
    await fs.mkdir(dir, { recursive: true });
    onDisk = await readIfPresent(file);
    if (onDisk !== null) return parse(onDisk, file);
    const old = importFile ? await readIfPresent(importFile) : null;
    // The copy shows that the import is complete. Someone then removed the state file to get a new baseline.
    if (old !== null && !(await exists(backupFile))) {
      const result = parse(old, importFile);
      if (result.original) return result;
      logger.warn(`Ignored ${importFile}: it is not a version 1 list.`);
    }
    const places = importFile ? `${file} or ${importFile}` : file;
    logger.warn(`Found no album list: ${places}. The first scan makes a new baseline.`);
    return { state: { albums: new Map(), baselineComplete: false, lastScanAt: null }, original: null };
  }

  // A baseline that was made before the import hides the albums that version 1 did not complete.
  async function warnIfNotImported() {
    if (!importFile || !baselineComplete) return;
    for (const entry of albums.values()) if (entry.status !== 'baseline') return;
    if (await exists(importFile) && !(await exists(backupFile))) {
      logger.warn(`The version 1 list ${importFile} is not imported, because ${file} exists. `
        + 'To import it, stop the program, delete the second file and start the program again.');
    }
  }

  // Also in read-only mode: the user must see the migrated list, and it holds no results of the run.
  async function saveMigration(source) {
    logger.info(`Migrated version 1 state file with ${albums.size} albums: ${source}`);
    try {
      await write();
      logger.info(`Wrote the migrated list: ${file}`);
    } catch (err) {
      logger.error(`Cannot write the migrated list: ${err.message}`);
    }
  }

  async function load() {
    try {
      const { state, source, original } = await read();
      ({ albums, baselineComplete, lastScanAt } = state);
      titles = new Map();
      for (const [key, entry] of albums) index(key, entry);
      version1Original = original;
      loadFailed = false;
      if (original) {
        await saveMigration(source);
      } else if (source) {
        logger.info(`Album list: ${file}, ${albums.size} albums`);
        await warnIfNotImported();
      }
    } catch (err) {
      loadFailed = true;
      err.retryable = false;
      throw err;
    }
  }

  async function backUpVersion1() {
    try {
      await fs.access(backupFile);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        err.retryable = false;
        throw err;
      }
      await writeAtomic(backupFile, version1Original);
    }
    version1Original = null;
  }

  async function write() {
    // An empty store must never replace a file that could not be read.
    if (loadFailed) throw fail('STATE_NOT_LOADED', `State file was not loaded and is not replaced: ${file}`);
    const current = await readIfPresent(file);
    if (current !== null && current !== onDisk) {
      throw fail('STATE_CHANGED', `The file changed after the start and is not replaced. Restart to use it: ${file}`);
    }
    if (version1Original) await backUpVersion1();
    const state = {
      version: 2,
      baselineComplete,
      lastScanAt,
      albums: Object.fromEntries(albums),
    };
    const content = `${JSON.stringify(state, null, 2)}\n`;
    await writeAtomic(file, content);
    onDisk = content;
  }

  function save() {
    if (readOnly) return Promise.resolve();
    const result = queue.then(write);
    // A failed save must not block the later ones.
    queue = result.catch(() => {});
    return result;
  }

  return {
    load,
    save,
    get size() {
      return albums.size;
    },
    get baselineComplete() {
      return baselineComplete;
    },
    get lastScanAt() {
      return lastScanAt;
    },
    has: (key) => albums.has(key),
    get(key) {
      const entry = albums.get(key);
      return entry && structuredClone(entry);
    },
    // The key of an album with the same title and a shared artist: Roon can change a credit.
    findRelated(album) {
      const parts = artistParts(album.artist);
      for (const [key, known] of titles.get(normalize(album.title)) ?? []) {
        if (parts.some((part) => known.has(part))) return key;
      }
      return undefined;
    },
    setBaseline(list) {
      const firstSeenAt = toIso(now());
      for (const album of list) put(albumKey(album), newEntry(album, 'baseline', firstSeenAt));
      baselineComplete = true;
    },
    addPending(album) {
      const key = albumKey(album);
      if (albums.has(key)) return;
      const nowIso = toIso(now());
      put(key, { ...newEntry(album, 'pending', nowIso), nextAttemptAt: nowIso });
    },
    update(key, patch) {
      const entry = albums.get(key);
      if (!entry) throw fail('STATE_UNKNOWN_KEY', `No album with key: ${key}`);
      const merged = checkEntry({ ...entry, ...patch });
      // Saving such an entry would make the next start fail with STATE_CORRUPT.
      if (!merged) throw fail('STATE_INVALID_PATCH', `Invalid update for album: ${key}`);
      put(key, merged);
    },
    setLastScan(ms) {
      lastScanAt = toIso(ms);
    },
    due(nowMs) {
      return [...albums]
        .filter(([, entry]) => (entry.status === 'pending' || entry.status === 'not_found')
          && (entry.nextAttemptAt === null || Date.parse(entry.nextAttemptAt) <= nowMs))
        .map(([key, entry]) => ({ key, ...structuredClone(entry) }))
        .sort((a, b) => (Date.parse(a.firstSeenAt) || 0) - (Date.parse(b.firstSeenAt) || 0));
    },
  };
}

module.exports = { createStore };
