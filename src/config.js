'use strict';

const path = require('node:path');

const DEFAULT_CONTACT = 'https://github.com/jtatknox/roon2lidarr';
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function loadConfig(env = process.env) {
  // Values are never echoed: a key pasted into the wrong variable must not reach the log.
  const problems = [];

  // Trimmed because .env files and Docker UIs often leave a stray space or newline.
  const read = (name, fallback) => String(env[name] ?? '').trim() || fallback;

  const url = (name, fallback) => {
    const value = read(name, fallback);
    let parsed = null;
    try {
      parsed = new URL(value);
    } catch {
      // Reported below together with the other URL faults.
    }
    // fetch() refuses credentials in a URL, and a query or fragment would swallow the API path.
    if (!/^https?:\/\//i.test(value) || !parsed || parsed.username || parsed.password || /[?#]/.test(value)) {
      problems.push(`${name} must be an http or https URL without user name, password, query or fragment`);
    }
    return value.replace(/\/+$/, '');
  };

  const integer = (name, fallback, min) => {
    const value = read(name, String(fallback));
    const number = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min) {
      problems.push(`${name} must be a whole number of at least ${min}`);
    }
    return number;
  };

  const duration = (name, fallback, unitMs) => {
    const value = read(name, String(fallback));
    const ms = Number(value) * unitMs;
    if (!/^(\d+(\.\d*)?|\.\d+)$/.test(value) || !Number.isFinite(ms)) {
      problems.push(`${name} must be a number that is not negative`);
    }
    return ms;
  };

  const apiKey = read('LIDARR_API_KEY', '');
  if (!apiKey) problems.push('LIDARR_API_KEY is required');

  const dryRunText = read('DRY_RUN', 'false').toLowerCase();
  const dryRun = ['1', 'true', 'yes'].includes(dryRunText);
  if (!dryRun && !['0', 'false', 'no'].includes(dryRunText)) {
    problems.push('DRY_RUN must be one of 1, true, yes, 0, false, no');
  }

  const logLevel = read('LOG_LEVEL', 'info').toLowerCase();
  if (!LOG_LEVELS.includes(logLevel)) {
    problems.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`);
  }

  const config = {
    lidarr: Object.freeze({
      apiKey,
      url: url('LIDARR_URL', 'http://synology.local:8686'),
      rootFolder: read('LIDARR_ROOT_FOLDER', '/data/media/music'),
      qualityProfileId: integer('LIDARR_QUALITY_PROFILE', 1, 1),
      metadataProfileId: integer('LIDARR_METADATA_PROFILE', 1, 1),
    }),
    musicbrainz: Object.freeze({
      url: url('MUSICBRAINZ_URL', 'https://musicbrainz.org'),
      contact: read('MUSICBRAINZ_CONTACT', DEFAULT_CONTACT),
    }),
    dataDir: path.resolve(read('DATA_DIR', './data')),
    // Version 1 kept its album list next to index.js.
    importDir: path.resolve(read('IMPORT_DIR', path.join(__dirname, '..'))),
    scanIntervalMs: duration('SCAN_INTERVAL_HOURS', 24, HOUR_MS),
    notFoundRetryMs: duration('RETRY_DAYS', 7, DAY_MS),
    maxNewAlbums: integer('MAX_NEW_ALBUMS', 100, 0),
    dryRun,
    logLevel,
  };

  if (problems.length > 0) {
    const err = new Error(`Invalid configuration: ${problems.join('; ')}`);
    err.code = 'CONFIG';
    err.retryable = false;
    throw err;
  }
  return Object.freeze(config);
}

module.exports = { loadConfig };
