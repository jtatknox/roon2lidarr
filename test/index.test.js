'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const root = path.join(__dirname, '..');

function setup(t, { configError, loadError, baselineComplete = false, dryRun = false, check = async () => ({ version: '3.1' }) } = {}) {
  const seen = { infos: [], logged: [], checks: 0, cycles: 0, stores: [], errors: [], warnings: [], exits: [], roon: null, stopped: 0, started: 0 };
  const logger = {
    debug() {},
    info: (m) => seen.infos.push(m),
    warn: (m) => seen.warnings.push(m),
    error: (m) => seen.logged.push(m),
  };
  const fakes = {
    './src/config': {
      loadConfig: () => {
        if (configError) throw configError;
        return { dryRun, dataDir: '/nowhere', importDir: '/old', logLevel: 'info' };
      },
    },
    './src/logger': { createLogger: () => logger },
    './src/store': {
      createStore: (options) => {
        seen.stores.push(options);
        return { baselineComplete, async load() { if (loadError) throw loadError; } };
      },
    },
    './src/roon': {
      createRoon: (options) => {
        seen.roon = options;
        return { start: () => { seen.started += 1; }, stop: () => { seen.stopped += 1; } };
      },
    },
    './src/musicbrainz': { createMusicBrainz: () => ({}) },
    './src/lidarr': { createLidarr: () => ({ check: () => { seen.checks += 1; return check(); } }) },
    './src/sync': { createSync: () => ({ async runOnce() { seen.cycles += 1; return {}; } }) },
  };
  const load = Module._load;
  Module._load = function (request, ...rest) {
    return Object.hasOwn(fakes, request) ? fakes[request] : load.call(this, request, ...rest);
  };
  delete require.cache[path.join(root, 'index.js')];
  const { main } = require('../index.js');
  Module._load = load;

  const signals = ['SIGINT', 'SIGTERM'];
  const before = signals.map((s) => process.listeners(s));
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.mock.method(console, 'error', (m) => seen.errors.push(m));
  t.mock.method(process, 'exit', (code) => seen.exits.push(code));
  t.after(() => {
    signals.forEach((s, i) => process.listeners(s)
      .filter((l) => !before[i].includes(l))
      .forEach((l) => process.removeListener(s, l)));
    process.exitCode = undefined;
  });
  return { main, seen };
}

test('a configuration error or a damaged state file stops with one message', async (t) => {
  for (const options of [
    { configError: Object.assign(new Error('LIDARR_API_KEY is required'), { code: 'CONFIG' }) },
    { loadError: Object.assign(new Error('Damaged: /data/album_cache.json'), { code: 'STATE_CORRUPT' }) },
  ]) {
    await t.test(Object.keys(options)[0], async (s) => {
      const { main, seen } = setup(s, options);
      await main({ env: {} });
      assert.equal(process.exitCode, 1);
      assert.equal(seen.errors.length, 1);
      assert.doesNotMatch(seen.errors[0], /\n\s+at /);
      assert.equal(seen.started, 0);
    });
  }
});

test('two pairings run two cycles with exactly one hourly timer', async (t) => {
  const { main, seen } = setup(t);
  const spy = t.mock.method(globalThis, 'setInterval');
  await main({ env: {} });
  assert.equal(seen.cycles, 0);
  await seen.roon.onPaired();
  await seen.roon.onPaired();
  assert.equal(seen.cycles, 2);
  assert.equal(spy.mock.callCount(), 1);
  assert.equal(spy.mock.calls[0].arguments[1], 3600000);
});

test('a complete baseline runs a cycle at start; dry run is read only and logged', async (t) => {
  const { main, seen } = setup(t, { baselineComplete: true, dryRun: true });
  await main({ env: {} });
  assert.equal(seen.cycles, 1);
  assert.equal(seen.stores[0].readOnly, true);
  assert.equal(seen.warnings.filter((m) => m.includes('DRY RUN')).length, 1);
  t.mock.timers.tick(3600000);
  assert.equal(seen.cycles, 2);
});

test('a signal clears the timer, stops Roon and exits with code 0', async (t) => {
  const { main, seen } = setup(t);
  await main({ env: {} });
  process.listeners('SIGTERM').at(-1)();
  assert.equal(seen.stopped, 1);
  assert.deepEqual(seen.exits, [0]);
  t.mock.timers.tick(3600000);
  assert.equal(seen.cycles, 0);
});

test('Lidarr is checked once at start and the version is logged', async (t) => {
  const { main, seen } = setup(t);
  await main({ env: {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.checks, 1);
  assert.ok(seen.infos.includes('Lidarr 3.1 is ready'));
});

test('a failed or hanging Lidarr check does not stop or delay the start', async (t) => {
  for (const [name, check, logged] of [
    ['rejects', async () => { throw new Error('wrong key'); }, ['Cannot use Lidarr: wrong key']],
    ['hangs', () => new Promise(() => {}), []],
  ]) {
    await t.test(name, async (s) => {
      const { main, seen } = setup(s, { check });
      await main({ env: {} });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(seen.started, 1);
      assert.equal(process.exitCode, undefined);
      assert.deepEqual(seen.logged, logged);
    });
  }
});
