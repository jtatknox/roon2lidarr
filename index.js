'use strict';

const { loadConfig } = require('./src/config');
const { createLogger } = require('./src/logger');
const { createStore } = require('./src/store');
const { createRoon } = require('./src/roon');
const { createMusicBrainz } = require('./src/musicbrainz');
const { createLidarr } = require('./src/lidarr');
const { createSync } = require('./src/sync');

const CYCLE_INTERVAL_MS = 60 * 60 * 1000;

// The exit code is set instead of calling process.exit, so that stderr is written completely.
function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

async function main({ env = process.env } = {}) {
  let config;
  let logger;
  let store;
  try {
    config = loadConfig(env);
    logger = createLogger(config.logLevel);
    store = createStore({ dir: config.dataDir, importDir: config.importDir, logger, readOnly: config.dryRun });
    await store.load();
  } catch (err) {
    fail(`Cannot start: ${err.message}`);
    return;
  }

  if (config.dryRun) logger.warn('DRY RUN: nothing is changed in Lidarr, and new albums and results are not saved.');

  let sync;
  const cycle = () => sync.runOnce();
  const roon = createRoon({ config, logger, onPaired: cycle, onUnpaired: () => {} });
  const musicbrainz = createMusicBrainz({ config, logger });
  const lidarr = createLidarr({ config, logger });
  sync = createSync({ config, logger, store, roon, musicbrainz, lidarr });

  try {
    roon.start();
  } catch (err) {
    fail(`Cannot start the Roon connection: ${err.message}`);
    return;
  }

  // Not awaited. The first scan does not use Lidarr, so a wrong setting would otherwise show only days later.
  Promise.resolve()
    .then(() => lidarr.check())
    .then(
      ({ version }) => logger.info(`Lidarr ${version} is ready`),
      (err) => logger.error(`Cannot use Lidarr: ${err.message}`),
    );

  // The only timer of the process: a timer for each pairing would make cycles pile up.
  const timer = setInterval(cycle, CYCLE_INTERVAL_MS);

  const shutdown = () => {
    logger.info('Stopping');
    clearInterval(timer);
    try {
      roon.stop();
    } catch (err) {
      logger.warn(`Cannot stop the Roon connection: ${err.message}`);
    }
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  // Retries do not need Roon, so do not wait for the pairing.
  if (store.baselineComplete) cycle();
}

if (require.main === module) main();

module.exports = { main };
