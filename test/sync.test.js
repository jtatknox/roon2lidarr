'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const keyOf = ({ artist, title }) => `${artist}|${title}`.toLowerCase();
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === './matcher') return { albumKey: keyOf };
  return load.call(this, request, ...rest);
};
const { createSync } = require('../src/sync');
Module._load = load;

const HOUR = 3600000;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const albums = (n, prefix = 'A') => Array.from({ length: n }, (_, i) => ({ artist: 'Band', title: `${prefix}${i}` }));
const fail = (retryable, message = 'boom') => Object.assign(new Error(message), { retryable });

function fakeStore(clock) {
  const entries = new Map();
  const store = {
    baselineComplete: false,
    lastScanAt: null,
    saves: [],
    entries,
    get size() { return entries.size; },
    has: (key) => entries.has(key),
    get: (key) => entries.has(key) ? { ...entries.get(key) } : undefined,
    async save() { store.saves.push(new Map([...entries].map(([k, v]) => [k, { ...v }]))); },
    setBaseline(list) {
      for (const a of list) entries.set(keyOf(a), { ...a, status: 'baseline', attempts: 0, nextAttemptAt: null });
      store.baselineComplete = true;
    },
    findRelated(a) {
      const parts = (artist) => artist.toLowerCase().split('/').map((p) => p.trim());
      return [...entries].find(([, e]) => e.title.toLowerCase() === a.title.toLowerCase()
        && parts(e.artist).some((p) => parts(a.artist).includes(p)))?.[0];
    },
    addPending(a) {
      if (!entries.has(keyOf(a))) {
        entries.set(keyOf(a), { ...a, status: 'pending', attempts: 0, releaseGroupId: null, nextAttemptAt: iso(clock.t) });
      }
    },
    update(key, patch) {
      if (!entries.has(key)) throw new Error('no such key');
      Object.assign(entries.get(key), patch);
    },
    setLastScan(ms) { store.lastScanAt = iso(ms); },
    due: (at) => [...entries].filter(([, e]) => ['pending', 'not_found'].includes(e.status)
      && (e.nextAttemptAt === null || Date.parse(e.nextAttemptAt) <= at)).map(([key, e]) => ({ key, ...e })),
  };
  return store;
}

function setup({ config = {}, library = albums(3) } = {}) {
  const clock = { t: T0 };
  const logs = [];
  const logger = Object.fromEntries(['debug', 'info', 'warn', 'error']
    .map((level) => [level, (m) => logs.push(`${level} ${m}`)]));
  const store = fakeStore(clock);
  const calls = [];
  const world = {
    clock, logs, store, calls, library, connected: true,
    listError: null,
    find: ({ title }) => ({ releaseGroupId: `rg-${title}`, title, artistName: 'Band', type: 'Album', firstReleaseDate: '1990-02-01' }),
    ensure: () => ({ action: 'added' }),
    check: () => ({ version: '3' }),
  };
  world.sync = createSync({
    config: { scanIntervalMs: DAY, notFoundRetryMs: 7 * DAY, maxNewAlbums: 100, ...config },
    logger,
    store,
    now: () => clock.t,
    roon: {
      isConnected: () => world.connected,
      async listAlbums() {
        calls.push('list');
        if (world.listError) throw world.listError;
        return world.library;
      },
    },
    musicbrainz: { async findReleaseGroup(a) { calls.push(`find ${a.title}`); return world.find(a); } },
    lidarr: {
      async check() { calls.push('check'); return world.check(); },
      async ensureAlbum(id) { calls.push(`ensure ${id}`); return world.ensure(id); },
    },
  });
  // Runs a baseline with the current library, then returns to a clean call list one day later.
  world.baseline = async () => {
    await world.sync.runOnce();
    calls.length = 0;
    clock.t += DAY;
  };
  return world;
}

test('the first scan records the baseline and sends nothing', async () => {
  const w = setup();
  const summary = await w.sync.runOnce();
  assert.deepEqual(summary, { skipped: false, scanned: 3, newAlbums: 0, processed: 0, done: 0, notFound: 0, failed: 0 });
  assert.equal(w.store.baselineComplete, true);
  assert.equal(w.store.lastScanAt, iso(T0));
  assert.equal(w.store.saves.length, 1);
  assert.deepEqual(w.calls, ['list']);
});

test('a failed or empty first scan changes nothing; the next one makes no album new', async () => {
  const w = setup();
  for (const [error, library] of [['Roon browse request failed: NetworkError', albums(3)], [null, []]]) {
    w.listError = error && fail(true, error);
    w.library = library;
    await w.sync.runOnce();
    assert.equal(w.store.size, 0);
    assert.equal(w.store.lastScanAt, null);
    assert.equal(w.store.saves.length, 0);
  }
  w.library = albums(3);
  const summary = await w.sync.runOnce();
  assert.equal(summary.newAlbums, 0);
  assert.equal(w.calls.includes('check'), false);
});

test('a new album is processed after the scan interval, with a log of the decision', async () => {
  const w = setup();
  await w.baseline();
  w.library = [...albums(3), { artist: 'Band', title: 'New' }, { artist: 'Band', title: 'New' }];
  w.clock.t -= 1;
  await w.sync.runOnce();
  assert.deepEqual(w.calls, []);
  w.clock.t += 1;
  const summary = await w.sync.runOnce();
  assert.equal(summary.newAlbums, 1);
  assert.equal(summary.done, 1);
  assert.deepEqual(w.calls, ['list', 'check', 'find New', 'ensure rg-New']);
  const entry = w.store.get('band|new');
  assert.equal(entry.status, 'done');
  assert.equal(entry.releaseGroupId, 'rg-New');
  assert.equal(entry.attempts, 1);
  assert.equal(entry.lastAttemptAt, iso(w.clock.t));
  assert.equal(entry.nextAttemptAt, null);
  assert.ok(w.logs.some((l) => l.includes('1990') && l.includes('https://musicbrainz.org/release-group/rg-New')));
  assert.ok(w.logs.some((l) => l.includes('Lidarr action added')));
});

test('too many new albums are refused; MAX_NEW_ALBUMS 0 has no limit', async () => {
  const w = setup({ config: { maxNewAlbums: 2 } });
  await w.baseline();
  const before = w.store.lastScanAt;
  w.library = [...albums(3), ...albums(3, 'N')];
  const summary = await w.sync.runOnce();
  assert.equal(summary.newAlbums, 0);
  assert.equal(w.store.size, 3);
  assert.equal(w.store.lastScanAt, before);
  assert.ok(w.logs.some((l) => l.startsWith('error') && l.includes('MAX_NEW_ALBUMS')));
  assert.deepEqual(w.calls, ['list']);

  const unlimited = setup({ config: { maxNewAlbums: 0 } });
  await unlimited.baseline();
  unlimited.library = [...albums(3), ...albums(300, 'N')];
  assert.equal((await unlimited.sync.runOnce()).newAlbums, 300);
});

test('retries run without a scan and without a Roon connection', async () => {
  const w = setup();
  await w.baseline();
  w.store.addPending({ artist: 'Band', title: 'Old' });
  w.connected = false;
  const summary = await w.sync.runOnce();
  assert.equal(summary.done, 1);
  assert.deepEqual(w.calls, ['check', 'find Old', 'ensure rg-Old']);
});

test('a second runOnce during a cycle is skipped', async () => {
  const w = setup();
  const first = w.sync.runOnce();
  assert.deepEqual(await w.sync.runOnce(), { skipped: true });
  await first;
  assert.equal((await w.sync.runOnce()).skipped, false);
});

test('Lidarr not available at check: no entry changes', async () => {
  const w = setup();
  w.store.addPending({ artist: 'Band', title: 'x' });
  w.connected = false;
  const before = w.store.get('band|x');
  w.check = () => { throw fail(false, 'LIDARR_CONFIG'); };
  const summary = await w.sync.runOnce();
  assert.equal(summary.processed, 0);
  assert.deepEqual(w.store.get('band|x'), before);
  assert.deepEqual(w.calls, ['check']);
});

test('the results map to the entry states', async () => {
  const w = setup();
  w.connected = false;
  for (const title of ['none', 'unknown', 'files', 'monitored', 'odd']) w.store.addPending({ artist: 'Band', title });
  const find = w.find;
  w.find = (a) => a.title === 'none' ? null : find(a);
  const actions = { 'rg-unknown': 'unknown', 'rg-files': 'has_files', 'rg-monitored': 'already_monitored', 'rg-odd': 'surprise' };
  w.ensure = (id) => ({ action: actions[id] });
  const summary = await w.sync.runOnce();
  assert.deepEqual(summary, { skipped: false, scanned: 0, newAlbums: 0, processed: 5, done: 2, notFound: 2, failed: 1 });
  assert.equal(w.store.get('band|none').status, 'not_found');
  assert.equal(w.store.get('band|none').nextAttemptAt, iso(T0 + 7 * DAY));
  assert.equal(w.store.get('band|unknown').releaseGroupId, 'rg-unknown');
  assert.equal(w.store.get('band|unknown').status, 'not_found');
  assert.equal(w.store.get('band|odd').status, 'pending');
});

test('errors back off from the time after the work, up to 24 h', async () => {
  const w = setup();
  w.connected = false;
  w.store.addPending({ artist: 'Band', title: 'x' });
  w.ensure = () => { w.clock.t += 1000; throw fail(false, 'bad request'); };
  for (const hours of [1, 2, 4, 8, 16, 24, 24]) {
    await w.sync.runOnce();
    const entry = w.store.get('band|x');
    assert.equal(entry.status, 'pending');
    assert.equal(entry.lastError, 'bad request');
    assert.equal(entry.nextAttemptAt, iso(w.clock.t + hours * HOUR));
    w.clock.t += hours * HOUR;
  }
  assert.equal(w.store.get('band|x').attempts, 7);
});

test('a retryable Lidarr error stops the cycle; another error does not', async () => {
  const w = setup();
  w.connected = false;
  for (const title of ['a', 'b', 'c']) w.store.addPending({ artist: 'Band', title });
  w.ensure = (id) => {
    if (id === 'rg-a') throw 'a string error';
    throw fail(true);
  };
  const summary = await w.sync.runOnce();
  assert.equal(summary.processed, 2);
  assert.equal(w.store.get('band|a').lastError, 'a string error');
  assert.equal(w.store.get('band|c').attempts, 0);
  assert.equal(w.store.saves.at(-1).get('band|b').attempts, 1);
});

test('3 retryable MusicBrainz errors in sequence stop the cycle', async () => {
  const w = setup();
  w.connected = false;
  const titles = ['f1', 'f2', 'ok', 'f3', 'f4', 'f5', 'never'];
  for (const title of titles) w.store.addPending({ artist: 'Band', title });
  const find = w.find;
  w.find = (a) => { if (a.title.startsWith('f')) throw fail(true); return find(a); };
  const summary = await w.sync.runOnce();
  assert.equal(summary.processed, 6);
  assert.equal(summary.failed, 5);
  assert.equal(w.calls.includes('find never'), false);
});

test('the state is saved after each album', async () => {
  const w = setup();
  w.connected = false;
  for (const title of ['a', 'b']) w.store.addPending({ artist: 'Band', title });
  await w.sync.runOnce();
  assert.equal(w.store.saves.length, 2);
  assert.equal(w.store.saves[0].get('band|a').status, 'done');
  assert.equal(w.store.saves[0].get('band|b').status, 'pending');
});

test('runOnce never rejects, also when save or the store fails', async () => {
  const w = setup();
  w.store.save = async () => { throw new Error('disk full'); };
  await w.sync.runOnce();
  w.store.addPending({ artist: 'Band', title: 'a' });
  assert.equal((await w.sync.runOnce()).done, 1);
  w.store.due = () => { throw new Error('broken'); };
  assert.equal((await w.sync.runOnce()).skipped, false);
  assert.ok(w.logs.some((l) => l.includes('disk full')));
});

test('dry run is shown in the action log', async () => {
  const w = setup();
  w.connected = false;
  w.store.addPending({ artist: 'Band', title: 'a' });
  w.ensure = () => ({ action: 'monitored', dryRun: true });
  await w.sync.runOnce();
  assert.ok(w.logs.some((l) => l.includes('Lidarr action monitored (dry run')));
});

test('a known album with a changed artist credit is not new and does not count', async () => {
  const w = setup({ config: { maxNewAlbums: 1 }, library: [{ artist: 'A', title: 'Same' }] });
  await w.baseline();
  w.library = [{ artist: 'A / B', title: 'Same' }, { artist: 'C', title: 'Other' }];
  const summary = await w.sync.runOnce();
  assert.equal(summary.newAlbums, 1);
  assert.equal(w.store.has('a / b|same'), false);
  assert.equal(w.store.size, 2);
  assert.ok(w.logs.some((l) => l.startsWith('debug') && l.includes('A / B - Same')));
});

test('a pairing during a retry gets its scan in the same cycle, one time only', async () => {
  const w = setup();
  await w.baseline();
  w.store.addPending({ artist: 'Band', title: 'retry' });
  w.connected = false;
  w.library = [...albums(3), { artist: 'Band', title: 'New' }];
  const find = w.find;
  let during;
  w.find = async (a) => {
    if (a.title === 'retry') {
      w.connected = true;
      during = await w.sync.runOnce();
    }
    return find(a);
  };
  const summary = await w.sync.runOnce();
  assert.deepEqual(during, { skipped: true });
  assert.deepEqual(summary, { skipped: false, scanned: 4, newAlbums: 1, processed: 2, done: 2, notFound: 0, failed: 0 });
  assert.deepEqual(w.calls, ['check', 'find retry', 'ensure rg-retry', 'list', 'check', 'find New', 'ensure rg-New']);
});

test('a failed scan is not repeated in the same cycle', async () => {
  const w = setup();
  w.listError = fail(true);
  await w.sync.runOnce();
  assert.deepEqual(w.calls, ['list']);
});
