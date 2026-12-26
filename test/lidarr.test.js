'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createLidarr } = require('../src/lidarr');

const KEY = 'k3y-do-not-print';
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const json = (data, status = 200) => () => Response.json(data, { status });
const status = (code, body = '') => () => new Response(body, { status: code });

const CHECK_ROUTES = {
  'GET /system/status': json({ version: '3.1.6.5079' }),
  'GET /rootfolder': json([{ path: '/music/' }]),
  'GET /qualityprofile': json([{ id: 1, name: 'Any' }]),
  'GET /metadataprofile': json([{ id: 1, name: 'Standard' }]),
};

// Each route is one answer, or a list of answers of which the last one repeats.
function setup(routes, { dryRun = false, url = 'http://lidarr.test/lidarr', ...lidarr } = {}) {
  const calls = [];
  const sleeps = [];
  globalThis.fetch = async (target, init) => {
    const { pathname, search } = new URL(target);
    const name = `${init.method} ${pathname.replace('/lidarr/api/v1', '')}`;
    calls.push({
      name, search, key: init.headers['X-Api-Key'], body: init.body && JSON.parse(init.body),
    });
    const route = routes[name];
    assert.ok(route, `unexpected request ${name}`);
    if (!Array.isArray(route)) return route();
    return (route.length > 1 ? route.shift() : route[0])();
  };
  const client = createLidarr({
    config: {
      dryRun,
      lidarr: {
        url, apiKey: KEY, rootFolder: '/music', qualityProfileId: 1, metadataProfileId: 1, ...lidarr,
      },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    sleep: async (ms) => { sleeps.push(ms); },
  });
  const names = () => calls.map((call) => call.name);
  return { client, calls, sleeps, names };
}

const existing = (extra) => ({ id: 27, title: 'Lemons', monitored: false, foreignAlbumId: 'rg-1', ...extra });
const lookup = (artist) => ({
  title: 'Lemons',
  foreignAlbumId: 'rg-1',
  releases: [{ id: 0 }],
  artist: { artistName: 'Ty Segall', addOptions: { monitor: 'all' }, ...artist },
});
const addRoutes = (artist, post = status(201, '{}')) => ({
  'GET /album': json([]),
  'GET /album/lookup': json([lookup(artist)]),
  'POST /album': post,
});

test('check returns the version and ignores a slash at the end', async () => {
  const { client, calls } = setup(CHECK_ROUTES);
  assert.deepEqual(await client.check(), { version: '3.1.6.5079' });
  assert.ok(calls.every((call) => call.key === KEY));
});

test('wrong API key: LIDARR_CONFIG, one request, no key in the message', async () => {
  const { client, calls } = setup({ 'GET /system/status': status(401) });
  await assert.rejects(client.check(), (error) => {
    assert.equal(error.code, 'LIDARR_CONFIG');
    assert.equal(error.retryable, false);
    assert.ok(!error.message.includes(KEY));
    return true;
  });
  assert.equal(calls.length, 1);
});

test('missing root folder and profiles list the available values', async () => {
  for (const [options, expected] of [
    [{ rootFolder: '/nowhere' }, /LIDARR_ROOT_FOLDER.*\/music\//],
    [{ qualityProfileId: 9 }, /LIDARR_QUALITY_PROFILE 9.*1 \(Any\)/],
    [{ metadataProfileId: 9 }, /LIDARR_METADATA_PROFILE 9.*1 \(Standard\)/],
  ]) {
    const { client } = setup(CHECK_ROUTES, options);
    await assert.rejects(client.check(), { code: 'LIDARR_CONFIG', retryable: false, message: expected });
  }
});

test('GET is tried 3 times, with 1 s and 2 s waits', async () => {
  const { client, calls, sleeps } = setup({ 'GET /system/status': status(503, `<html>${KEY}</html>`) });
  await assert.rejects(client.check(), (error) => error.status === 503 && !error.message.includes(KEY));
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [1000, 2000]);
});

test('GET that is not retryable is tried once', async () => {
  const { client, calls } = setup({ 'GET /album': status(400) });
  await assert.rejects(client.ensureAlbum('rg-1'), { status: 400 });
  assert.equal(calls.length, 1);
});

test('an album with files or already monitored gets no write', async () => {
  for (const [album, action] of [
    [existing({ statistics: { trackFileCount: 3 } }), 'has_files'],
    [existing({ monitored: true }), 'already_monitored'],
  ]) {
    const { client, names, calls } = setup({ 'GET /album': json([album]) });
    assert.deepEqual(await client.ensureAlbum('rg-1'), { action, title: 'Lemons', artistName: null });
    assert.deepEqual(names(), ['GET /album']);
    assert.equal(calls[0].search, '?foreignAlbumId=rg-1');
  }
});

test('an unmonitored album is monitored and searched', async () => {
  const { client, calls, names } = setup({
    'GET /album': json([existing()]),
    'PUT /album/monitor': status(202),
    'POST /command': json({}, 201),
  });
  assert.equal((await client.ensureAlbum('rg-1')).action, 'monitored');
  assert.deepEqual(names(), ['GET /album', 'POST /command', 'PUT /album/monitor']);
  assert.deepEqual(calls[1].body, { name: 'AlbumSearch', albumIds: [27] });
  assert.deepEqual(calls[2].body, { albumIds: [27], monitored: true });
});

test('PUT and POST are never repeated', async () => {
  for (const [routes, writes] of [
    [{ 'GET /album': json([existing()]), 'POST /command': json({}, 201), 'PUT /album/monitor': status(503) },
      ['POST /command', 'PUT /album/monitor']],
    [addRoutes({}, status(503)), ['POST /album']],
    [addRoutes({}, () => { throw new DOMException('t', 'TimeoutError'); }), ['POST /album']],
  ]) {
    const { client, names, sleeps } = setup(routes);
    await assert.rejects(client.ensureAlbum('rg-1'), { retryable: true });
    assert.deepEqual(names().filter((name) => !name.startsWith('GET')), writes);
    assert.deepEqual(sleeps, []);
  }
});

test('a failed search leaves the album not monitored, and the next run does both', async () => {
  const { client, names } = setup({
    'GET /album': json([existing()]),
    'POST /command': [status(500), json({}, 201)],
    'PUT /album/monitor': status(202),
  });
  await assert.rejects(client.ensureAlbum('rg-1'), { status: 500, retryable: true });
  assert.deepEqual(names(), ['GET /album', 'POST /command']);
  assert.equal((await client.ensureAlbum('rg-1')).action, 'monitored');
  assert.deepEqual(names().slice(2), ['GET /album', 'POST /command', 'PUT /album/monitor']);
});

test('new artist payload', async () => {
  const { client, calls } = setup(addRoutes({ id: 0 }));
  assert.deepEqual(await client.ensureAlbum('rg-1'), { action: 'added', title: 'Lemons', artistName: 'Ty Segall' });
  assert.equal(calls[1].search, '?term=lidarr:rg-1');
  assert.deepEqual(calls[2].body, {
    title: 'Lemons',
    foreignAlbumId: 'rg-1',
    releases: [{ id: 0 }],
    monitored: true,
    addOptions: { searchForNewAlbum: true },
    artist: {
      artistName: 'Ty Segall',
      id: 0,
      monitored: true,
      monitorNewItems: 'none',
      qualityProfileId: 1,
      metadataProfileId: 1,
      rootFolderPath: '/music',
    },
  });
});

test('existing artist is not changed', async () => {
  const artist = { id: 4, monitored: false, rootFolderPath: '/other', addOptions: { monitor: 'all' } };
  const { client, calls } = setup(addRoutes(artist));
  await client.ensureAlbum('rg-1');
  assert.deepEqual(calls[2].body.artist, lookup(artist).artist);
  assert.equal(calls[2].body.monitored, true);
});

test('unknown album: no write', async () => {
  const { client, names } = setup({ 'GET /album': json([]), 'GET /album/lookup': json([]) });
  assert.equal((await client.ensureAlbum('rg-1')).action, 'unknown');
  assert.equal(names().length, 2);
});

const exists = json([{ errorCode: 'AlbumExistsValidator', errorMessage: 'exists' }], 400);

test('AlbumExistsValidator starts again at step 1', async () => {
  const { client, names } = setup({
    ...addRoutes({}, exists),
    'GET /album': [json([]), json([existing({ monitored: true })])],
  });
  assert.equal((await client.ensureAlbum('rg-1')).action, 'already_monitored');
  assert.deepEqual(names(), ['GET /album', 'GET /album/lookup', 'POST /album', 'GET /album']);
});

test('AlbumExistsValidator starts again only one time', async () => {
  const { client, names } = setup(addRoutes({}, exists));
  await assert.rejects(client.ensureAlbum('rg-1'), { status: 400 });
  assert.equal(names().filter((name) => name === 'POST /album').length, 2);
});

test('another 400 or a 2xx other than 201 is an error', async () => {
  const other = setup(addRoutes({}, json([{ errorCode: 'RootFolderValidator' }], 400)));
  await assert.rejects(other.client.ensureAlbum('rg-1'), { status: 400, retryable: false });
  assert.equal(other.calls.length, 3);
  const odd = setup(addRoutes({}, json([])));
  await assert.rejects(odd.client.ensureAlbum('rg-1'), { code: 'LIDARR_BAD_RESPONSE' });
});

test('dry run makes no write', async () => {
  for (const [routes, action] of [
    [addRoutes({}), 'added'],
    [{ 'GET /album': json([existing()]) }, 'monitored'],
    [{ 'GET /album': json([existing({ monitored: true })]) }, 'already_monitored'],
  ]) {
    const { client, names } = setup(routes, { dryRun: true });
    const outcome = await client.ensureAlbum('rg-1');
    assert.equal(outcome.action, action);
    assert.equal(outcome.dryRun, true);
    assert.ok(names().every((name) => name.startsWith('GET')));
  }
});

test('an answer that is not the wanted album leads to no write', async () => {
  for (const data of [{}, null, [existing(), existing()], [existing({ foreignAlbumId: 'other' })]]) {
    const { client, names } = setup({ 'GET /album': json(data) });
    await assert.rejects(client.ensureAlbum('rg-1'), { code: 'LIDARR_BAD_RESPONSE' });
    assert.deepEqual(names(), ['GET /album']);
  }
  const { client, calls } = setup({});
  await assert.rejects(client.ensureAlbum(''), { code: 'LIDARR_BAD_REQUEST' });
  assert.equal(calls.length, 0);
});
