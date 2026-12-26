'use strict';

const { requestJson } = require('./http');
const { normalize, titleVariants, artistCandidates, selectReleaseGroup } = require('./matcher');

const MIN_INTERVAL_MS = 1100;
const MAX_BACKOFF_MS = 10000;
const MAX_ATTEMPTS = 15;
const MAX_QUERIES = 6;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const quote = (text) => `"${text.replace(/[\\"]/g, '\\$&')}"`;

// normalize() keeps symbol-only names such as "!!!", which are query syntax when not quoted.
const words = (text) => normalize(text)
  .split(' ')
  .filter((word) => /^[\p{L}\p{N}\p{M}]+$/u.test(word))
  .join(' ');

// A composer variant is what follows "Prefix:" in an earlier variant.
const isComposerVariant = (variant, index, variants) => variants
  .slice(0, index)
  .some((longer) => longer.endsWith(variant) && /:\s*$/.test(longer.slice(0, -variant.length)));

function buildQueries({ artist, title }) {
  const titles = titleVariants(title).filter(Boolean);
  const artists = artistCandidates(artist).filter(Boolean);
  if (titles.length === 0 || artists.length === 0) return [];

  const stripped = titles.filter((t, i) => !isComposerVariant(t, i, titles)).at(-1);
  const composer = titles.find((t) => t !== stripped && stripped.endsWith(t)
    && /^[^:([]+:\s+$/.test(stripped.slice(0, -t.length)));
  // A "/" list is a set of credits that MusicBrainz does not match as one phrase.
  const others = artists[0].includes('/') ? artists.slice(1) : artists;
  const pairs = [
    [titles[0], artists[0]],
    ...others.flatMap((candidate) => [stripped, composer]
      .filter(Boolean)
      .map((variant) => [variant, candidate])),
  ];
  const quoted = [...new Set(pairs.map(([t, a]) => `releasegroup:${quote(t)} AND artist:${quote(a)}`))];

  const titleWords = words(stripped);
  const artistWords = words(artist);
  const loose = titleWords && artistWords
    ? [`releasegroup:(${titleWords}) AND artist:(${artistWords})`]
    : [];

  return [...quoted.slice(0, MAX_QUERIES - loose.length), ...loose];
}

function createMusicBrainz({ config, logger, sleep = defaultSleep, now = Date.now }) {
  const { version } = require('../package.json');
  const baseUrl = config.musicbrainz.url.replace(/\/+$/, '');
  const headers = { 'User-Agent': `roon2lidarr/${version} ( ${config.musicbrainz.contact} )` };

  let lastStart = -Infinity;
  let gate = Promise.resolve();

  // One queue for all calls, because the MusicBrainz limit applies to the whole client.
  function waitForSlot() {
    const slot = gate.then(async () => {
      const wait = Math.min(MIN_INTERVAL_MS, lastStart + MIN_INTERVAL_MS - now());
      if (wait > 0) await sleep(wait);
      lastStart = now();
    });
    gate = slot.catch(() => {});
    return slot;
  }

  async function fetchReleaseGroups(url) {
    const { status, data } = await requestJson(url, { headers });
    const groups = data?.['release-groups'];
    if (Array.isArray(groups)) return groups;
    const error = new Error(`MusicBrainz answered HTTP ${status} without a release-groups list`);
    throw Object.assign(error, { code: 'BAD_JSON', retryable: true });
  }

  async function search(query) {
    const url = `${baseUrl}/ws/2/release-group?query=${encodeURIComponent(query)}&fmt=json&limit=25`;
    for (let attempt = 1; ; attempt += 1) {
      await waitForSlot();
      try {
        return await fetchReleaseGroups(url);
      } catch (error) {
        if (!error.retryable) throw error;
        if (attempt === MAX_ATTEMPTS) {
          const unavailable = new Error(
            `MusicBrainz is unavailable after ${MAX_ATTEMPTS} attempts: ${error.message}`,
          );
          throw Object.assign(unavailable, { code: 'MUSICBRAINZ_UNAVAILABLE', retryable: true });
        }
        const backoff = Math.min(MIN_INTERVAL_MS * 1.3 ** (attempt - 1), MAX_BACKOFF_MS);
        const wait = Math.round(Math.max(error.retryAfterMs ?? 0, backoff));
        logger.debug(`MusicBrainz attempt ${attempt} failed, next in ${wait} ms: ${error.message}`);
        await sleep(wait);
      }
    }
  }

  async function findReleaseGroup({ artist, title }) {
    for (const query of buildQueries({ artist, title })) {
      logger.debug(`MusicBrainz query: ${query}`);
      const match = selectReleaseGroup({ artist, title }, await search(query));
      if (match) return match;
    }
    return null;
  }

  return { findReleaseGroup };
}

module.exports = { createMusicBrainz };
