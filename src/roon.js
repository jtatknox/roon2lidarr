'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { version } = require('../package.json');

const PAGE_SIZE = 100;
const REQUEST_TIMEOUT_MS = 30000;

function roonError(message) {
  const err = new Error(message);
  err.code = 'ROON';
  err.retryable = true;
  return err;
}

// Roon reports errors as plain strings, so every answer is converted here.
function request(service, method, options) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, body) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(roonError(`Roon ${method} request failed: ${err}`));
      else resolve(body);
    };
    const timer = setTimeout(() => finish('timeout'), REQUEST_TIMEOUT_MS);
    try {
      service[method](options, finish);
    } catch (err) {
      finish(err.message);
    }
  });
}

function createRoon({ config, logger, onPaired, onUnpaired }) {
  const stateFile = path.join(config.dataDir, 'roon-state.json');
  let api = null;
  let core = null;
  // Changes on each pairing event, so that a running scan can detect that its session is gone.
  let generation = 0;
  let stopped = false;

  function readState() {
    let text;
    try {
      text = fs.readFileSync(stateFile, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') {
        logger.warn(`Cannot read ${stateFile} (${err.code}). Authorize the extension again in Roon.`);
      }
      return {};
    }
    try {
      const state = JSON.parse(text);
      if (state && typeof state === 'object' && !Array.isArray(state)) return state;
    } catch {
      // The parser message can quote the file, which holds the token. Do not log it.
    }
    logger.warn(`${stateFile} is damaged. Authorize the extension again in Roon.`);
    return {};
  }

  function writeState(state) {
    const temporary = `${stateFile}.tmp`;
    try {
      fs.mkdirSync(config.dataDir, { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
      // The mode option has no effect if an earlier temporary file still exists.
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, stateFile);
    } catch (err) {
      // A throw here would go into the library's socket handler and stop the process.
      logger.error(`Cannot write ${stateFile} (${err.code || 'unknown error'})`);
    }
  }

  function notify(callback) {
    const report = (err) => logger.error(`Roon event handler failed: ${err.message}`);
    try {
      Promise.resolve(callback && callback()).catch(report);
    } catch (err) {
      report(err);
    }
  }

  function corePaired(paired) {
    if (stopped) return;
    core = paired;
    generation += 1;
    logger.info(`Paired with Roon Core "${paired.display_name}"`);
    notify(onPaired);
  }

  function coreUnpaired(unpaired) {
    if (stopped || !core || (unpaired && unpaired.core_id !== core.core_id)) return;
    logger.warn(`Lost the connection to Roon Core "${core.display_name}"`);
    core = null;
    generation += 1;
    notify(onUnpaired);
  }

  function start() {
    const RoonApi = require('node-roon-api');
    const RoonApiBrowse = require('node-roon-api-browse');
    stopped = false;
    api = new RoonApi({
      extension_id: 'com.github.jtatknox.roon2lidarr',
      display_name: 'Roon to Lidarr',
      display_version: version,
      publisher: 'jtatknox',
      email: 'none@example.com',
      website: 'https://github.com/jtatknox/roon2lidarr',
      // Any other level makes the library log its messages, token included.
      log_level: 'none',
      core_paired: corePaired,
      core_unpaired: coreUnpaired,
      get_persisted_state: readState,
      set_persisted_state: writeState,
    });
    api.init_services({ required_services: [RoonApiBrowse] });
    api.start_discovery();
    logger.info('Looking for a Roon Core. Authorize the extension in Roon: Settings, Extensions.');
  }

  function stop() {
    stopped = true;
    core = null;
    generation += 1;
    if (!api) return;
    api.stop_discovery();
    api.disconnect_all();
    api = null;
  }

  async function listAlbums() {
    if (!core) throw roonError('Not connected to a Roon Core');
    const startGeneration = generation;
    const service = core.services.RoonApiBrowse;

    async function call(method, options) {
      const body = await request(service, method, { hierarchy: 'browse', ...options });
      if (generation !== startGeneration) {
        throw roonError('The Roon Core changed or disconnected during the scan');
      }
      return body;
    }

    async function open(options) {
      const body = await call('browse', options);
      const list = body && body.action === 'list' ? body.list : null;
      if (!list || !Number.isInteger(list.count) || list.count < 0) {
        throw roonError('Roon browse did not return a list');
      }
      return list;
    }

    // Returns all items of a list or throws: a partial list would look like a smaller library.
    async function loadAll({ level, count }) {
      const items = [];
      while (items.length < count) {
        const offset = items.length;
        const page = await call('load', { level, offset, count: PAGE_SIZE });
        if (!page || !Array.isArray(page.items) || page.items.length === 0) {
          throw roonError(`Roon returned an empty page at ${offset} of ${count}`);
        }
        if (typeof page.offset === 'number' && page.offset !== offset) {
          throw roonError(`Roon returned the page at ${page.offset} instead of ${offset}`);
        }
        if (page.list && page.list.count !== count) {
          throw roonError(`The Roon list changed during the scan (${count} to ${page.list.count})`);
        }
        items.push(...page.items);
      }
      if (items.length !== count) {
        throw roonError(`Roon returned ${items.length} items instead of ${count}`);
      }
      return items;
    }

    async function enter(list, name, matches) {
      const items = await loadAll(list);
      const item = items.find((i) => i && typeof i.title === 'string' && matches(i.title));
      if (!item || !item.item_key) throw roonError(`Roon menu item "${name}" not found`);
      return open({ item_key: item.item_key });
    }

    const root = await open({ pop_all: true });
    const library = await enter(root, 'Library', (title) => title.toLowerCase().includes('library'));
    const albums = await enter(library, 'Albums', (title) => title === 'Albums');
    const items = await loadAll(albums);
    return items
      .filter((item) => item && item.title)
      .map((item) => ({ artist: item.subtitle || '', title: item.title }));
  }

  return { start, stop, isConnected: () => core !== null, listAlbums };
}

module.exports = { createRoon };
