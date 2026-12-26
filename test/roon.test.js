'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const { createRoon } = require('../src/roon');

let apis = [];
class FakeRoonApi {
  constructor(options) {
    this.options = options;
    this.calls = [];
    apis.push(this);
  }
  init_services(services) { this.services = services; }
  start_discovery() { this.calls.push('start_discovery'); }
  stop_discovery() { this.calls.push('stop_discovery'); }
  disconnect_all() { this.calls.push('disconnect_all'); }
}
const FakeBrowse = function FakeBrowse() {};

function setup(t, { dir } = {}) {
  apis = [];
  const load = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'node-roon-api') return FakeRoonApi;
    if (request === 'node-roon-api-browse') return FakeBrowse;
    return load.call(this, request, ...rest);
  };
  const dataDir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'roon-test-'));
  t.after(() => {
    Module._load = load;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const logs = [];
  const logger = Object.fromEntries(['debug', 'info', 'warn', 'error']
    .map((level) => [level, (m) => logs.push(`${level} ${m}`)]));
  const events = [];
  const roon = createRoon({
    config: { dataDir },
    logger,
    onPaired: () => events.push('paired'),
    onUnpaired: () => events.push('unpaired'),
  });
  roon.start();
  return { roon, api: apis[0], logs, events, dataDir };
}

const albumItems = (n) => Array.from({ length: n }, (_, i) => ({ title: `Album ${i}`, subtitle: `Artist ${i}`, hint: 'list' }));

// fault(step, method, options, respond) returns true if it has handled the request.
function fakeCore({ albums = albumItems(250), fault = () => false, id = 'core-1' } = {}) {
  const lists = [
    [{ title: 'My Live Radio', item_key: 'radio' }, { title: 'Library', item_key: 'lib' }],
    [{ title: 'Search', item_key: 'search' }, { title: 'Albums', item_key: 'albums' }],
    albums,
  ];
  const requests = [];
  let level = 0;
  const handle = (method, options, callback) => {
    requests.push({ method, ...options });
    const step = requests.length;
    if (fault(step, method, options, callback)) return;
    if (method === 'browse') {
      level = options.pop_all ? 0 : options.item_key === 'lib' ? 1 : 2;
      callback(false, { action: 'list', list: { level, count: lists[level].length } });
    } else {
      const items = lists[options.level].slice(options.offset, options.offset + options.count);
      callback(false, { items, offset: options.offset, list: { level: options.level, count: lists[options.level].length } });
    }
  };
  return {
    core_id: id,
    display_name: id,
    requests,
    services: {
      RoonApiBrowse: {
        browse: (o, cb) => handle('browse', o, cb),
        load: (o, cb) => handle('load', o, cb),
      },
    },
  };
}

const isRoonError = (pattern) => (err) => err instanceof Error && err.code === 'ROON'
  && err.retryable === true && pattern.test(err.message);

test('start uses the required options; stop disconnects', (t) => {
  const { roon, api } = setup(t);
  assert.equal(api.options.extension_id, 'com.github.jtatknox.roon2lidarr');
  assert.equal(api.options.display_name, 'Roon to Lidarr');
  assert.equal(api.options.log_level, 'none');
  assert.deepEqual(api.services, { required_services: [FakeBrowse] });
  roon.stop();
  assert.deepEqual(api.calls, ['start_discovery', 'stop_discovery', 'disconnect_all']);
  api.options.core_paired(fakeCore());
  assert.equal(roon.isConnected(), false);
});

test('listAlbums follows the navigation and loads all pages', async (t) => {
  const { roon, api } = setup(t);
  const albums = albumItems(250);
  albums[3] = { title: '', subtitle: 'Nobody' };
  albums[4] = { title: 'No artist' };
  const core = fakeCore({ albums });
  api.options.core_paired(core);
  const result = await roon.listAlbums();
  assert.equal(result.length, 249);
  assert.deepEqual(result[0], { artist: 'Artist 0', title: 'Album 0' });
  assert.deepEqual(result[3], { artist: '', title: 'No artist' });
  assert.deepEqual(core.requests[0], { method: 'browse', hierarchy: 'browse', pop_all: true });
  assert.deepEqual(core.requests.filter((r) => r.level === 2).map((r) => [r.offset, r.count]),
    [[0, 100], [100, 100], [200, 100]]);
});

test('listAlbums throws when not connected', async (t) => {
  const { roon } = setup(t);
  await assert.rejects(roon.listAlbums(), isRoonError(/Not connected/));
});

test('a Roon error string in each step gives an Error', async (t) => {
  const { roon, api } = setup(t);
  // 1-2 root, 3-4 library, 5 albums browse, 6-8 album pages
  for (let failing = 1; failing <= 8; failing += 1) {
    api.options.core_paired(fakeCore({
      fault: (step, m, o, cb) => step === failing && (cb('InvalidItemKey'), true),
    }));
    await assert.rejects(roon.listAlbums(), isRoonError(/InvalidItemKey/), `step ${failing}`);
  }
});

test('an empty page, a wrong total and a changed count are errors', async (t) => {
  const { roon, api } = setup(t);
  const page = (items, count) => (step, m, o, cb) => step === 7
    && (cb(false, { items, offset: 100, list: { level: 2, count } }), true);
  const cases = [
    [page([], 250), /empty page/],
    [page(albumItems(200), 250), /returned 300 items instead of 250/],
    [page(albumItems(100), 251), /changed during the scan/],
    [(step, m, o, cb) => step === 7 && (cb(false, { items: albumItems(100), offset: 0 }), true), /instead of 100/],
    [(step, m, o, cb) => step === 5 && (cb(false, { action: 'message', is_error: true }), true), /did not return a list/],
    [(step, m, o, cb) => step === 2 && (cb(false, { items: [{ title: 'Other' }, { title: 'x' }] }), true), /"Library" not found/],
  ];
  for (const [fault, pattern] of cases) {
    api.options.core_paired(fakeCore({ fault }));
    await assert.rejects(roon.listAlbums(), isRoonError(pattern));
  }
});

test('a disconnect or a core change during a scan is an error', async (t) => {
  const { roon, api, events } = setup(t);
  const first = fakeCore({
    fault: (step) => {
      if (step === 7) api.options.core_unpaired(first);
      return false;
    },
  });
  api.options.core_paired(first);
  await assert.rejects(roon.listAlbums(), isRoonError(/changed or disconnected/));
  assert.equal(roon.isConnected(), false);

  const second = fakeCore({
    fault: (step) => {
      if (step === 7) api.options.core_paired(fakeCore({ id: 'core-2' }));
      return false;
    },
  });
  api.options.core_paired(second);
  await assert.rejects(roon.listAlbums(), isRoonError(/changed or disconnected/));
  assert.deepEqual(events, ['paired', 'unpaired', 'paired', 'paired']);
  // A late unpair of the old core does not remove the new one.
  api.options.core_unpaired(second);
  assert.equal(roon.isConnected(), true);
});

test('a request times out after 30 s; a late callback has no effect', async (t) => {
  const { roon, api } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let late;
  const core = fakeCore({ fault: (step, m, o, cb) => { late = cb; return true; } });
  api.options.core_paired(core);
  const scan = roon.listAlbums();
  t.mock.timers.tick(30000);
  await assert.rejects(scan, isRoonError(/timeout/));
  late(false, { action: 'list', list: { level: 0, count: 2 } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(core.requests.length, 1);
});

test('a service that throws gives a ROON error', async (t) => {
  const { roon, api } = setup(t);
  api.options.core_paired(fakeCore({ fault: () => { throw new Error('socket closed'); } }));
  await assert.rejects(roon.listAlbums(), isRoonError(/socket closed/));
});

test('the persisted state is private, and damage does not leak the token', (t) => {
  const { api, dataDir, logs } = setup(t);
  const file = path.join(dataDir, 'roon-state.json');
  assert.deepEqual(api.options.get_persisted_state(), {});
  assert.equal(logs.filter((l) => l.startsWith('warn')).length, 0);
  fs.writeFileSync(`${file}.tmp`, 'old', { mode: 0o644 });
  api.options.set_persisted_state({ tokens: { a: 'SECRET' } });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(api.options.get_persisted_state(), { tokens: { a: 'SECRET' } });
  for (const damaged of ['SECRET{', 'null', '[1]']) {
    fs.writeFileSync(file, damaged);
    assert.deepEqual(api.options.get_persisted_state(), {});
  }
  assert.equal(logs.filter((l) => /damaged/.test(l)).length, 3);
  assert.equal(logs.some((l) => l.includes('SECRET')), false);
});

test('a failed state write is logged and does not throw', (t) => {
  const { api, dataDir, logs } = setup(t);
  fs.mkdirSync(path.join(dataDir, 'roon-state.json'));
  api.options.set_persisted_state({ tokens: { a: 'SECRET' } });
  assert.match(logs.at(-1), /^error Cannot write/);
  assert.equal(logs.some((l) => l.includes('SECRET')), false);
});
