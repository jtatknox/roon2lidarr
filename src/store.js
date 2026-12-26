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

function createStore({ dir, logger, readOnly = false, now = Date.now }) {
  const file = path.join(dir, FILE_NAME);
  const backupFile = path.join(dir, BACKUP_NAME);
  let albums = new Map();
  let baselineComplete = false;
  let lastScanAt = null;
  let version1Original = null;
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

  async function read() {
    await fs.mkdir(dir, { recursive: true });
    let content;
    try {
      content = await fs.readFile(file);
    } catch (err) {
      if (err.code === 'ENOENT') return { state: { albums: new Map(), baselineComplete: false, lastScanAt: null } };
      throw err;
    }

    let data;
    try {
      data = JSON.parse(content.toString('utf8'));
    } catch {
      throw fail('STATE_CORRUPT', `State file is not valid JSON, repair or remove it: ${file}`);
    }

    const isVersion1 = isObject(data) && data.version === undefined;
    let state = null;
    if (isVersion1) state = migrateVersion1(data, toIso(now()));
    else if (isObject(data) && data.version === 2) state = parseVersion2(data);
    if (!state) {
      throw fail('STATE_CORRUPT', `State file has an unknown structure, repair or remove it: ${file}`);
    }
    return { state, original: isVersion1 ? content : null };
  }

  async function load() {
    try {
      const { state, original = null } = await read();
      ({ albums, baselineComplete, lastScanAt } = state);
      titles = new Map();
      for (const [key, entry] of albums) index(key, entry);
      version1Original = original;
      loadFailed = false;
      if (original) logger.info(`Migrated version 1 state file with ${albums.size} albums`);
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
    if (version1Original) await backUpVersion1();
    const state = {
      version: 2,
      baselineComplete,
      lastScanAt,
      albums: Object.fromEntries(albums),
    };
    await writeAtomic(file, `${JSON.stringify(state, null, 2)}\n`);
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
