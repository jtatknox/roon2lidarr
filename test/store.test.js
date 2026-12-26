'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createStore } = require('../src/store');

const NOW = Date.parse('2026-01-02T00:00:00.000Z');
const logger = { debug() {}, info() {}, warn() {}, error() {} };

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'r2l-store-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

const open = (dir, options = {}) => createStore({ dir, logger, now: () => NOW, ...options });
const read = async (dir, name = 'album_cache.json') => fs.readFile(path.join(dir, name), 'utf8');
const lemons = { artist: 'Ty Segall', title: 'Lemons' };

test('missing file and folder give an empty state', async (t) => {
  const dir = path.join(await tempDir(t), 'a', 'b');
  const store = open(dir);
  await store.load();
  assert.equal(store.size, 0);
  assert.equal(store.baselineComplete, false);
  assert.equal(store.lastScanAt, null);
});

test('baseline, pending, update, due and round trip', async (t) => {
  const dir = await tempDir(t);
  let time = NOW;
  const store = open(dir, { now: () => time });
  await store.load();
  store.setBaseline([lemons]);
  store.addPending(lemons);
  assert.equal(store.get('ty segall|lemons').status, 'baseline');

  time = NOW + 2000;
  store.addPending({ artist: 'B', title: 'Later' });
  time = NOW + 1000;
  store.addPending({ artist: 'A', title: 'Earlier' });
  assert.deepEqual(store.due(NOW + 5000).map((e) => e.key), ['a|earlier', 'b|later']);
  assert.deepEqual(store.due(NOW + 1000).map((e) => e.key), ['a|earlier']);

  store.update('a|earlier', { status: 'done', releaseGroupId: 'x', nextAttemptAt: null });
  store.update('b|later', { status: 'not_found', nextAttemptAt: null });
  assert.deepEqual(store.due(0).map((e) => e.key), ['b|later']);
  store.get('a|earlier').status = 'pending';
  assert.equal(store.get('a|earlier').status, 'done');
  assert.equal(store.get('none'), undefined);
  assert.throws(() => store.update('none', {}), Error);
  assert.throws(() => store.update('b|later', { status: 'bad' }), Error);

  store.setLastScan(NOW);
  await store.save();
  const reopened = open(dir);
  await reopened.load();
  assert.equal(reopened.size, 3);
  assert.equal(reopened.baselineComplete, true);
  assert.equal(reopened.lastScanAt, '2026-01-02T00:00:00.000Z');
  assert.deepEqual(reopened.get('a|earlier'), store.get('a|earlier'));
});

test('damaged or unknown files throw and stay unchanged', async (t) => {
  const contents = [
    '{"version": 2, "alb', '', '[]', '{}', '{"version":3,"albums":{}}', '{"version":2,"albums":{}}',
    '{"version":2,"baselineComplete":true,"albums":{"k":{"artist":"a","title":"t","status":"x"}}}',
    '{"albums":[["no separator",{}]]}',
  ];
  for (const content of contents) {
    const dir = await tempDir(t);
    const file = path.join(dir, 'album_cache.json');
    await fs.writeFile(file, content);
    const store = open(dir);
    await assert.rejects(store.load(), (err) => err.code === 'STATE_CORRUPT'
      && err.retryable === false && err.message.includes(file));
    await assert.rejects(store.save(), Error);
    assert.equal(await read(dir), content);
    assert.deepEqual(await fs.readdir(dir), ['album_cache.json']);
  }
});

test('other read errors throw', async (t) => {
  const dir = await tempDir(t);
  await fs.mkdir(path.join(dir, 'album_cache.json'));
  await assert.rejects(open(dir).load(), { code: 'EISDIR', retryable: false });
});

test('read only never writes', async (t) => {
  const dir = await tempDir(t);
  const store = open(dir, { readOnly: true });
  await store.load();
  store.setBaseline([lemons]);
  await store.save();
  assert.deepEqual(await fs.readdir(dir), []);
});

test('concurrent saves give a whole file and no temporary files', async (t) => {
  const dir = await tempDir(t);
  const store = open(dir);
  await store.load();
  const saves = [];
  for (let i = 0; i < 20; i += 1) {
    store.addPending({ artist: 'A', title: `T${i}` });
    saves.push(store.save());
  }
  await Promise.all(saves);
  assert.equal(Object.keys(JSON.parse(await read(dir)).albums).length, 20);
  assert.deepEqual(await fs.readdir(dir), ['album_cache.json']);
});

test('version 1 migration', async (t) => {
  const dir = await tempDir(t);
  const original = JSON.stringify({
    albums: [
      ['Base|One', { initialCacheEntry: true, musicBrainzId: null, dateFound: '2025-01-01T00:00:00.000Z' }],
      ['Done|Two', { lidarrProcessed: true, musicBrainzId: 'id-2' }],
      ['Lost|Three', { lidarrProcessed: true, musicBrainzId: null }],
      ['Wait|Four|Part', { lidarrProcessed: false, musicBrainzId: 'weak' }],
      ['A / B|Same', { lidarrProcessed: false }],
      ['B/A|Same', { lidarrProcessed: true, musicBrainzId: 'id-same' }],
      ['C|Coll', { lidarrProcessed: true }],
      ['c|coll!', { initialCacheEntry: true }],
      ['C|COLL', { lidarrProcessed: true, musicBrainzId: 'late' }],
    ],
    lastCacheDate: 'Sun Oct 26 2025',
  });
  await fs.writeFile(path.join(dir, 'album_cache.json'), original);
  const store = open(dir);
  await store.load();
  assert.equal(store.size, 6);
  assert.equal(store.baselineComplete, true);
  assert.equal(store.lastScanAt, null);
  assert.equal(store.get('base|one').status, 'baseline');
  assert.equal(store.get('base|one').firstSeenAt, '2025-01-01T00:00:00.000Z');
  assert.equal(store.get('done|two').status, 'done');
  assert.equal(store.get('done|two').releaseGroupId, 'id-2');
  assert.equal(store.get('lost|three').status, 'not_found');
  assert.equal(store.get('wait|four part').status, 'pending');
  assert.equal(store.get('wait|four part').title, 'Four|Part');
  assert.equal(store.get('wait|four part').releaseGroupId, null);
  assert.equal(store.get('a;b|same').status, 'done');
  assert.equal(store.get('c|coll').status, 'baseline');
  assert.deepEqual(store.due(NOW).map((e) => e.key).sort(), ['lost|three', 'wait|four part']);
  assert.equal(await read(dir, 'album_cache.v1.json'), original);
  assert.equal(JSON.parse(await read(dir)).version, 2);
  await store.save();
  assert.equal(await read(dir, 'album_cache.v1.json'), original);
  assert.equal(JSON.parse(await read(dir)).version, 2);
});

test('an existing version 1 copy is not replaced', async (t) => {
  const dir = await tempDir(t);
  await fs.writeFile(path.join(dir, 'album_cache.json'), '{"albums":[]}');
  await fs.writeFile(path.join(dir, 'album_cache.v1.json'), 'keep');
  const store = open(dir);
  await store.load();
  assert.equal(store.baselineComplete, false);
  await store.save();
  assert.equal(await read(dir, 'album_cache.v1.json'), 'keep');
});

test('findRelated follows a changed artist credit in both directions', async (t) => {
  const dir = await tempDir(t);
  const short = { artist: 'Black Moth Super Rainbow', title: 'Cobra Juicy' };
  const long = { artist: 'Black Moth Super Rainbow / High Tides', title: 'Cobra Juicy' };
  for (const [known, wanted] of [[short, long], [long, short]]) {
    const store = open(dir);
    store.setBaseline([known]);
    const key = store.findRelated(wanted);
    assert.equal(store.get(key).artist, known.artist);
    assert.equal(store.findRelated({ ...wanted, title: 'Dandelion Gum' }), undefined);
    assert.equal(store.findRelated({ ...wanted, artist: 'Tobacco' }), undefined);
  }
});

test('findRelated covers loaded, added and updated entries', async (t) => {
  const dir = await tempDir(t);
  const first = open(dir);
  await first.load();
  first.addPending({ artist: 'A; B | C', title: 'Odd' });
  first.addPending({ artist: ';|;', title: 'Symbols | ;' });
  await first.save();
  const store = open(dir);
  await store.load();
  assert.equal(store.findRelated({ artist: 'A; B | C / D', title: 'odd' }), 'a b c|odd');
  assert.equal(store.findRelated({ artist: 'B', title: 'Odd' }), undefined);
  assert.equal(store.findRelated({ artist: ';|; / D', title: 'Symbols | ;' }), ';|;|symbols');
  assert.equal(store.findRelated({ artist: ';', title: 'Symbols | ;' }), undefined);
  store.update('a b c|odd', { title: 'Even' });
  assert.equal(store.findRelated({ artist: 'A; B | C', title: 'Odd' }), undefined);
  assert.equal(store.findRelated({ artist: 'A; B | C', title: 'Even' }), 'a b c|odd');
});

test('findRelated never relates an empty artist or title', async (t) => {
  const store = open(await tempDir(t));
  store.setBaseline([{ artist: '', title: 'X' }, { artist: 'A', title: '' }]);
  assert.equal(store.findRelated({ artist: '', title: 'X' }), undefined);
  assert.equal(store.findRelated({ title: 'X' }), undefined);
  assert.equal(store.findRelated({ artist: ' / ', title: 'X' }), undefined);
  assert.equal(store.findRelated({ artist: 'A', title: '' }), undefined);
});

const version1 = JSON.stringify({
  albums: [['Base|One', { initialCacheEntry: true }], ['Wait|Two', { lidarrProcessed: false }]],
  lastCacheDate: 'Sun Oct 26 2025',
});

function recorder() {
  const lines = [];
  const add = (level) => (text) => lines.push(`${level} ${text}`);
  return { lines, logger: { debug() {}, info: add('info'), warn: add('warn'), error: add('error') } };
}

// The folder layout of a real upgrade: the old list is in the program folder, the new data in its data folder.
async function upgradeFolder(t) {
  const importDir = await tempDir(t);
  const dir = path.join(importDir, 'data');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(importDir, 'album_cache.json'), version1);
  return { importDir, dir };
}

test('the version 1 list is imported from its old folder', async (t) => {
  const { importDir, dir } = await upgradeFolder(t);
  const { lines, logger: log } = recorder();
  const dry = open(dir, { importDir, logger: log, readOnly: true });
  await dry.load();
  assert.equal(dry.get('base|one').status, 'baseline');
  assert.deepEqual(dry.due(NOW).map((e) => e.key), ['wait|two']);
  assert.match(lines.join('\n'), new RegExp(`Migrated .* 2 albums: ${path.join(importDir, 'album_cache.json')}`));
  // A dry run writes the migrated list, but not its results.
  const migrated = await read(dir);
  assert.equal(JSON.parse(migrated).albums['wait|two'].status, 'pending');
  assert.equal(await read(dir, 'album_cache.v1.json'), version1);
  assert.equal(await read(importDir), version1);
  dry.update('wait|two', { status: 'done' });
  await dry.save();
  assert.equal(await read(dir), migrated);

  lines.length = 0;
  const store = open(dir, { importDir, logger: log });
  await store.load();
  assert.deepEqual(lines, [`info Album list: ${path.join(dir, 'album_cache.json')}, 2 albums`]);
  assert.deepEqual(store.due(NOW).map((e) => e.key), ['wait|two']);
});

test('the log names each place without an album list', async (t) => {
  const importDir = await tempDir(t);
  const { lines, logger: log } = recorder();
  await open(path.join(importDir, 'data'), { importDir, logger: log }).load();
  assert.equal(lines.length, 1);
  for (const place of ['data/album_cache.json', 'album_cache.json']) assert.ok(lines[0].includes(path.join(importDir, place)));
});

test('the import does not occur again after someone removes the state file', async (t) => {
  const { importDir, dir } = await upgradeFolder(t);
  await fs.writeFile(path.join(dir, 'album_cache.v1.json'), version1);
  const store = open(dir, { importDir });
  await store.load();
  assert.equal(store.size, 0);
});

test('a baseline from before the import gives a warning until the import is done', async (t) => {
  const { importDir, dir } = await upgradeFolder(t);
  const first = open(dir);
  await first.load();
  first.setBaseline([lemons]);
  await first.save();

  const { lines, logger: log } = recorder();
  const store = open(dir, { importDir, logger: log });
  await store.load();
  assert.equal(store.size, 1);
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^warn .* is not imported/);

  lines.length = 0;
  await fs.writeFile(path.join(dir, 'album_cache.v1.json'), version1);
  await open(dir, { importDir, logger: log }).load();
  assert.doesNotMatch(lines.join(), /warn/);
});

test('a damaged or foreign file in the old folder', async (t) => {
  const { importDir, dir } = await upgradeFolder(t);
  const old = path.join(importDir, 'album_cache.json');
  for (const content of ['', '{"albums":[[']) {
    await fs.writeFile(old, content);
    await assert.rejects(open(dir, { importDir }).load(), (err) => err.code === 'STATE_CORRUPT' && err.message.includes(old));
  }
  await fs.writeFile(old, '{"version":2,"baselineComplete":true,"lastScanAt":null,"albums":{}}');
  const { lines, logger: log } = recorder();
  const store = open(dir, { importDir, logger: log });
  await store.load();
  assert.equal(store.baselineComplete, false);
  assert.match(lines[0], /^warn Ignored/);
});

test('a file that someone else changed is not replaced', async (t) => {
  const dir = await tempDir(t);
  const store = open(dir);
  await store.load();
  // Someone adds the version 1 list while the program waits for Roon.
  await fs.writeFile(path.join(dir, 'album_cache.json'), version1);
  store.setBaseline([lemons]);
  await assert.rejects(store.save(), { code: 'STATE_CHANGED', retryable: false });
  assert.equal(await read(dir), version1);

  await fs.rm(path.join(dir, 'album_cache.json'));
  await store.save();
  await store.save();
  assert.equal(JSON.parse(await read(dir)).version, 2);
});

test('a migrated list that cannot be written gives an error and stays usable', async (t) => {
  const { importDir, dir } = await upgradeFolder(t);
  const { lines, logger: log } = recorder();
  // A file in the place of the data folder makes the write fail, also for root.
  const info = (text) => {
    log.info(text);
    fsSync.rmdirSync(dir);
    fsSync.writeFileSync(dir, '');
  };
  const store = open(dir, { importDir, logger: { ...log, info } });
  await store.load();
  assert.equal(store.due(NOW).length, 1);
  assert.match(lines.at(-1), /^error Cannot write the migrated list/);
});
