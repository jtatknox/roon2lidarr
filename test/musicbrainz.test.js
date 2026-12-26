'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createMusicBrainz } = require('../src/musicbrainz');
const { version } = require('../package.json');

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const BUSY = () => new Response('{"error":"busy"}', { status: 503, headers: { 'Retry-After': '1' } });
const found = (groups) => () => Response.json({ 'release-groups': groups });
const group = (title, artist) => ({
  id: 'rg-1', title, 'primary-type': 'Album', score: 100,
  'artist-credit': [{ name: artist, artist: { id: 'a-1', name: artist } }],
});

// The fake clock moves only when the client sleeps, so request start times show the rate limit.
function setup(...answers) {
  let time = 0;
  const calls = [];
  const sleeps = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: new URL(url), query: new URL(url).searchParams.get('query'), init, at: time });
    return (answers.length > 1 ? answers.shift() : answers[0])();
  };
  const client = createMusicBrainz({
    config: { musicbrainz: { url: 'http://mb.test', contact: 'me@example.org' } },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    sleep: async (ms) => { sleeps.push(ms); time += ms; },
    now: () => time,
  });
  return { client, calls, sleeps };
}

const album = { artist: 'Ty Segall', title: 'Lemons' };

test('returns a match, with the required URL and User-Agent', async () => {
  const { client, calls } = setup(found([group('Lemons', 'Ty Segall')]));
  const match = await client.findReleaseGroup(album);
  assert.equal(match.releaseGroupId, 'rg-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, '/ws/2/release-group');
  assert.equal(calls[0].url.searchParams.get('fmt'), 'json');
  assert.equal(calls[0].url.searchParams.get('limit'), '25');
  assert.equal(calls[0].query, 'releasegroup:"Lemons" AND artist:"Ty Segall"');
  assert.equal(calls[0].init.headers['User-Agent'], `roon2lidarr/${version} ( me@example.org )`);
});

test('escapes only backslash and quote; the loose query is last and lower case', async () => {
  const { client, calls } = setup(found([]));
  assert.equal(await client.findReleaseGroup({ artist: 'AND OR', title: 'A "B" \\ (C)' }), null);
  assert.equal(calls[0].query, 'releasegroup:"A \\"B\\" \\\\ (C)" AND artist:"AND OR"');
  assert.equal(calls.at(-1).query, 'releasegroup:(a b c) AND artist:(and or)');
});

test('at most 6 unique queries, 1100 ms apart', async () => {
  const { client, calls } = setup(found([]));
  const wanted = { artist: 'A One / B Two / C Three, D Four', title: 'Bach: Goldberg Variations (Remastered)' };
  assert.equal(await client.findReleaseGroup(wanted), null);
  assert.equal(calls.length, 6);
  assert.equal(new Set(calls.map((call) => call.query)).size, 6);
  assert.match(calls.at(-1).query, /^releasegroup:\(bach goldberg variations\) AND artist:\(/);
  for (let i = 1; i < calls.length; i += 1) assert.ok(calls[i].at - calls[i - 1].at >= 1100);
});

test('the composer variant is searched with each artist of a "/" list', async () => {
  const { client, calls } = setup(found([]));
  await client.findReleaseGroup({
    artist: 'Murray Perahia / Johann Sebastian Bach',
    title: 'Bach: Goldberg Variations (Remastered)',
  });
  const queries = calls.map((call) => call.query);
  assert.ok(queries.includes('releasegroup:"Goldberg Variations" AND artist:"Murray Perahia"'));
  assert.equal(queries.length, 6);
});

test('a plain title with a single artist gives a quoted and a loose query', async () => {
  const { client, calls } = setup(found([]));
  assert.equal(await client.findReleaseGroup(album), null);
  assert.deepEqual(calls.map((call) => call.query), [
    'releasegroup:"Lemons" AND artist:"Ty Segall"',
    'releasegroup:(lemons) AND artist:(ty segall)',
  ]);
});

test('the rate limit holds across concurrent calls', async () => {
  const { client, calls } = setup(found([group('Lemons', 'Ty Segall')]));
  await Promise.all([client.findReleaseGroup(album), client.findReleaseGroup(album)]);
  assert.ok(calls[1].at - calls[0].at >= 1100);
});

test('retries 503 with Retry-After and growing waits', async () => {
  const { client, calls, sleeps } = setup(BUSY, BUSY, BUSY, found([group('Lemons', 'Ty Segall')]));
  assert.ok(await client.findReleaseGroup(album));
  assert.equal(calls.length, 4);
  assert.deepEqual(sleeps, [1100, 1430, 1859]);
});

test('waits for a long Retry-After, and uses the backoff without one', async () => {
  const slow = () => new Response('', { status: 503, headers: { 'Retry-After': '30' } });
  const bare = () => new Response('<html>', { status: 503 });
  const { client, sleeps } = setup(slow, bare, found([group('Lemons', 'Ty Segall')]));
  await client.findReleaseGroup(album);
  assert.deepEqual(sleeps, [30000, 1430]);
});

test('throws after 15 attempts and never returns null', async () => {
  const { client, calls, sleeps } = setup(BUSY);
  await assert.rejects(client.findReleaseGroup(album), { code: 'MUSICBRAINZ_UNAVAILABLE', retryable: true });
  assert.equal(calls.length, 15);
  assert.equal(sleeps.length, 14);
  assert.equal(Math.max(...sleeps), 10000);
});

test('a 200 without a release-groups list is retried, not "no match"', async () => {
  for (const answer of [() => new Response(''), () => Response.json({}), () => new Response('<html>')]) {
    const { client, calls } = setup(answer);
    await assert.rejects(client.findReleaseGroup(album), { code: 'MUSICBRAINZ_UNAVAILABLE' });
    assert.equal(calls.length, 15);
  }
});

test('timeouts and network errors are retried', async () => {
  const timeout = () => { throw new DOMException('timed out', 'TimeoutError'); };
  const network = () => { throw new TypeError('fetch failed'); };
  const { client, calls } = setup(timeout, network, found([group('Lemons', 'Ty Segall')]));
  assert.ok(await client.findReleaseGroup(album));
  assert.equal(calls.length, 3);
});

test('400 is thrown immediately', async () => {
  const { client, calls } = setup(() => new Response('bad query', { status: 400 }));
  await assert.rejects(client.findReleaseGroup(album), { code: 'HTTP_STATUS', status: 400, retryable: false });
  assert.equal(calls.length, 1);
});

test('symbol-only names give no loose query with query syntax', async () => {
  const { client, calls } = setup(found([]));
  await client.findReleaseGroup({ artist: '!!!', title: '!!!' });
  assert.equal(calls.length, 1);
});
