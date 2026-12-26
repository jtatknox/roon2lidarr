'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadConfig } = require('../src/config');

const key = { LIDARR_API_KEY: 'secret-key' };
const rejects = (env, pattern) => assert.throws(() => loadConfig(env), (err) => {
  assert.equal(err.code, 'CONFIG');
  assert.equal(err.retryable, false);
  assert.match(err.message, pattern);
  assert.doesNotMatch(err.message, /secret-key/);
  return true;
});

test('defaults, also for empty strings', () => {
  const config = loadConfig({ ...key, LIDARR_URL: '', MAX_NEW_ALBUMS: '', DRY_RUN: '' });
  assert.deepEqual(config, {
    lidarr: {
      apiKey: 'secret-key',
      url: 'http://synology.local:8686',
      rootFolder: '/data/media/music',
      qualityProfileId: 1,
      metadataProfileId: 1,
    },
    musicbrainz: { url: 'https://musicbrainz.org', contact: 'https://github.com/jtatknox/roon2lidarr' },
    dataDir: path.resolve('./data'),
    importDir: path.resolve(__dirname, '..'),
    scanIntervalMs: 86400000,
    notFoundRetryMs: 604800000,
    maxNewAlbums: 100,
    dryRun: false,
    logLevel: 'info',
  });
  assert.ok(Object.isFrozen(config) && Object.isFrozen(config.lidarr) && Object.isFrozen(config.musicbrainz));
});

test('URL keeps a base path and loses end slashes', () => {
  assert.equal(loadConfig({ ...key, LIDARR_URL: 'https://host/lidarr//' }).lidarr.url, 'https://host/lidarr');
});

test('values are read', () => {
  const config = loadConfig({
    ...key, MAX_NEW_ALBUMS: '0', DRY_RUN: 'yes', SCAN_INTERVAL_HOURS: '0.5', RETRY_DAYS: '1', LOG_LEVEL: 'debug',
  });
  assert.equal(config.maxNewAlbums, 0);
  assert.equal(config.dryRun, true);
  assert.equal(config.scanIntervalMs, 1800000);
  assert.equal(config.notFoundRetryMs, 86400000);
  assert.equal(config.logLevel, 'debug');
  for (const value of ['0', 'false', 'no']) assert.equal(loadConfig({ ...key, DRY_RUN: value }).dryRun, false);
});

test('wrong values are errors', () => {
  for (const [name, value] of [
    ['LIDARR_URL', 'ftp://host'], ['LIDARR_URL', 'host:8686'], ['LIDARR_URL', 'http://u:p@host'],
    ['MUSICBRAINZ_URL', 'nonsense'], ['LIDARR_QUALITY_PROFILE', 'abc'], ['LIDARR_METADATA_PROFILE', '0'],
    ['SCAN_INTERVAL_HOURS', '-1'], ['RETRY_DAYS', '7d'], ['MAX_NEW_ALBUMS', '1.5'],
    ['DRY_RUN', 'maybe'], ['LOG_LEVEL', 'trace'],
  ]) rejects({ ...key, [name]: value }, new RegExp(name));
});

test('all problems are in one error without values', () => {
  rejects({ MAX_NEW_ALBUMS: 'secret-key', LOG_LEVEL: 'loud' }, /LIDARR_API_KEY.*LOG_LEVEL.*MAX_NEW_ALBUMS/);
  rejects({ ...key, LIDARR_URL: 'secret-key' }, /LIDARR_URL/);
});
