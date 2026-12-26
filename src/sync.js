'use strict';

const { albumKey } = require('./matcher');

const HOUR_MS = 60 * 60 * 1000;
const MAX_MUSICBRAINZ_FAILURES = 3;
const DONE_ACTIONS = new Set(['added', 'monitored', 'already_monitored', 'has_files']);

const label = ({ artist, title }) => `"${artist || 'Unknown'} - ${title}"`;
const messageOf = (err) => (err && err.message) || String(err);

function describeMatch(match) {
  const year = match.firstReleaseDate ? match.firstReleaseDate.slice(0, 4) : 'year unknown';
  return `"${match.title}" by ${match.artistName} (${match.type || 'type unknown'}, ${year}) `
    + `https://musicbrainz.org/release-group/${match.releaseGroupId}`;
}

function createSync({ config, logger, store, roon, musicbrainz, lidarr, now = Date.now }) {
  let running = false;
  const iso = (ms) => new Date(ms).toISOString();

  async function save() {
    try {
      await store.save();
    } catch (err) {
      logger.error(`Cannot save the state file: ${messageOf(err)}`);
    }
  }

  function scanIsDue() {
    if (!roon.isConnected()) return false;
    const last = Date.parse(store.lastScanAt);
    return Number.isNaN(last) || last + config.scanIntervalMs <= now();
  }

  async function scan(summary) {
    logger.info('Reading the albums from Roon');
    const albums = await roon.listAlbums();
    // Roon can answer with an empty library while it starts.
    if (albums.length === 0) throw new Error('Roon returned zero albums');
    summary.scanned = albums.length;

    if (!store.baselineComplete) {
      store.setBaseline(albums);
      logger.info(`First scan: recorded ${store.size} albums as the baseline. They are not sent to Lidarr.`);
    } else {
      const added = new Map();
      for (const album of albums) {
        const key = albumKey(album);
        if (store.has(key)) continue;
        // Roon can change the artist credit of a known album, which changes its key.
        const related = store.findRelated(album);
        if (related === undefined) added.set(key, album);
        else logger.debug(`${label(album)} is not new: it is known as ${related}`);
      }
      if (config.maxNewAlbums !== 0 && added.size > config.maxNewAlbums) {
        logger.error(`Found ${added.size} new albums, more than MAX_NEW_ALBUMS (${config.maxNewAlbums}). `
          + 'None of them are added. If they are correct, increase MAX_NEW_ALBUMS (0 = no limit) and restart.');
        return;
      }
      for (const album of added.values()) {
        logger.info(`New album: ${label(album)}`);
        store.addPending(album);
      }
      summary.newAlbums = added.size;
      logger.info(`Scan complete: ${albums.length} albums, ${added.size} new`);
    }
    store.setLastScan(now());
    await save();
  }

  function retryLater(status, extra = {}) {
    return { status, nextAttemptAt: iso(now() + config.notFoundRetryMs), lastError: null, ...extra };
  }

  // Returns the changes for the entry. Errors go to the caller.
  async function sendToLidarr(item, match) {
    const name = label(item);
    if (!match) {
      logger.info(`${name}: no safe match in MusicBrainz, will try again later`);
      return retryLater('not_found');
    }
    logger.info(`${name}: MusicBrainz match ${describeMatch(match)}`);
    const result = await lidarr.ensureAlbum(match.releaseGroupId);
    const { releaseGroupId } = match;
    const dryRun = result.dryRun ? ' (dry run, nothing changed)' : '';
    logger.info(`${name}: Lidarr action ${result.action}${dryRun}`);
    if (result.action === 'unknown') return retryLater('not_found', { releaseGroupId });
    if (!DONE_ACTIONS.has(result.action)) throw new Error(`Unknown Lidarr action "${result.action}"`);
    return { status: 'done', releaseGroupId, nextAttemptAt: null, lastError: null };
  }

  async function processDue(summary) {
    const due = store.due(now());
    if (due.length === 0) return;
    try {
      await lidarr.check();
    } catch (err) {
      logger.error(`Cannot use Lidarr, ${due.length} albums wait: ${messageOf(err)}`);
      return;
    }

    let musicBrainzFailures = 0;
    for (const item of due) {
      const attempts = (item.attempts || 0) + 1;
      let source = 'MusicBrainz';
      let patch;
      let stopReason = null;
      try {
        const match = await musicbrainz.findReleaseGroup({ artist: item.artist, title: item.title });
        musicBrainzFailures = 0;
        source = 'Lidarr';
        patch = await sendToLidarr(item, match);
      } catch (err) {
        const hours = Math.min(2 ** (attempts - 1), 24);
        patch = { status: 'pending', lastError: messageOf(err), nextAttemptAt: iso(now() + hours * HOUR_MS) };
        logger.warn(`${label(item)}: ${source} failed, will try again in ${hours} h: ${patch.lastError}`);
        const retryable = Boolean(err && err.retryable);
        if (source === 'Lidarr') {
          if (retryable) stopReason = 'Lidarr is not available';
        } else {
          musicBrainzFailures = retryable ? musicBrainzFailures + 1 : 0;
          if (musicBrainzFailures >= MAX_MUSICBRAINZ_FAILURES) stopReason = 'MusicBrainz is not available';
        }
      }

      summary.processed += 1;
      if (patch.status === 'done') summary.done += 1;
      else if (patch.status === 'not_found') summary.notFound += 1;
      else summary.failed += 1;

      try {
        store.update(item.key, { ...patch, attempts, lastAttemptAt: iso(now()) });
      } catch (err) {
        logger.error(`${label(item)}: cannot update the state: ${messageOf(err)}`);
      }
      await save();

      if (stopReason) {
        logger.warn(`${stopReason}. Stopping this cycle.`);
        return;
      }
    }
  }

  // Returns whether a scan was tried.
  async function pass(summary) {
    const scanning = scanIsDue();
    if (scanning) {
      try {
        await scan(summary);
      } catch (err) {
        logger.error(`Scan failed, will try again: ${messageOf(err)}`);
      }
    }
    await processDue(summary);
    return scanning;
  }

  async function runOnce() {
    if (running) return { skipped: true };
    running = true;
    const summary = { skipped: false, scanned: 0, newAlbums: 0, processed: 0, done: 0, notFound: 0, failed: 0 };
    try {
      // Roon can pair during the processing, and the cycle for that pairing is skipped.
      if (!(await pass(summary)) && scanIsDue()) await pass(summary);
      if (summary.processed > 0) {
        logger.info(`Processed ${summary.processed} albums: ${summary.done} done, `
          + `${summary.notFound} not found, ${summary.failed} failed`);
      }
    } catch (err) {
      logger.error(`Cycle failed: ${messageOf(err)}`);
    } finally {
      running = false;
    }
    return summary;
  }

  return { runOnce };
}

module.exports = { createSync };
