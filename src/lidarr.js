'use strict';

const { requestJson } = require('./http');

const GET_ATTEMPTS = 3;
const TIMEOUT_MS = 30000;
// Lidarr asks its metadata server during lookup and add, which can be very slow.
const SLOW_TIMEOUT_MS = 120000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const trimSlash = (path) => String(path).replace(/[/\\]+$/, '');

function lidarrError(code, message) {
  return Object.assign(new Error(message), { code, retryable: false });
}

// An unexpected answer must never be read as "the album is not there", which leads to a write.
function expectList(data, path) {
  if (Array.isArray(data)) return data;
  throw lidarrError('LIDARR_BAD_RESPONSE', `Lidarr ${path} did not return a list`);
}

const isAlbumExists = (error) => error.status === 400
  && Array.isArray(error.data)
  && error.data.some((entry) => entry?.errorCode === 'AlbumExistsValidator');

function createLidarr({ config, logger, sleep = defaultSleep }) {
  const { url, apiKey, rootFolder, qualityProfileId, metadataProfileId } = config.lidarr;
  const baseUrl = `${url.replace(/\/+$/, '')}/api/v1`;

  async function send(method, path, { body, timeoutMs = TIMEOUT_MS } = {}) {
    try {
      return await requestJson(`${baseUrl}${path}`, {
        method, headers: { 'X-Api-Key': apiKey }, body, timeoutMs,
      });
    } catch (error) {
      if (error.status !== 401) throw error;
      throw lidarrError('LIDARR_CONFIG', 'Lidarr rejected the API key (HTTP 401). Check LIDARR_API_KEY.');
    }
  }

  // Only reads are repeated: a repeated write could add or search an album twice.
  async function get(path, options) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return (await send('GET', path, options)).data;
      } catch (error) {
        if (!error.retryable || attempt === GET_ATTEMPTS) throw error;
        logger.debug(`Lidarr request failed, trying again: ${error.message}`);
        await sleep(attempt * 1000);
      }
    }
  }

  async function checkProfile(path, variable, wanted) {
    const profiles = expectList(await get(path), path);
    if (profiles.some((profile) => profile.id === wanted)) return;
    const available = profiles.map((profile) => `${profile.id} (${profile.name})`).join(', ');
    throw lidarrError('LIDARR_CONFIG', `${variable} ${wanted} is not in Lidarr. Available: ${available || 'none'}`);
  }

  async function check() {
    const status = await get('/system/status');
    if (!status?.version) {
      throw lidarrError('LIDARR_CONFIG', 'LIDARR_URL does not answer like Lidarr: no version in /system/status');
    }

    const folders = expectList(await get('/rootfolder'), '/rootfolder');
    if (!folders.some((folder) => trimSlash(folder.path) === trimSlash(rootFolder))) {
      const available = folders.map((folder) => folder.path).join(', ');
      throw lidarrError('LIDARR_CONFIG',
        `LIDARR_ROOT_FOLDER "${rootFolder}" is not in Lidarr. Available: ${available || 'none'}`);
    }

    await checkProfile('/qualityprofile', 'LIDARR_QUALITY_PROFILE', qualityProfileId);
    await checkProfile('/metadataprofile', 'LIDARR_METADATA_PROFILE', metadataProfileId);
    return { version: status.version };
  }

  const result = (action, album) => ({
    action,
    title: album?.title ?? null,
    artistName: album?.artist?.artistName ?? null,
    ...(config.dryRun ? { dryRun: true } : {}),
  });

  async function monitorExisting(album) {
    if ((album.statistics?.trackFileCount ?? 0) > 0) return result('has_files', album);
    if (album.monitored === true) return result('already_monitored', album);
    if (!config.dryRun) {
      // Search first: a monitored album that was never searched looks complete to the next run.
      await send('POST', '/command', { body: { name: 'AlbumSearch', albumIds: [album.id] } });
      await send('PUT', '/album/monitor', { body: { albumIds: [album.id], monitored: true } });
    }
    return result('monitored', album);
  }

  function additionPayload(album) {
    const payload = { ...album, monitored: true, addOptions: { searchForNewAlbum: true } };
    if (album.artist.id) return payload;
    // monitorNewItems 'none' stops Lidarr from monitoring the whole discography.
    payload.artist = {
      ...album.artist,
      monitored: true,
      monitorNewItems: 'none',
      qualityProfileId,
      metadataProfileId,
      rootFolderPath: rootFolder,
    };
    delete payload.artist.addOptions;
    return payload;
  }

  async function add(album) {
    if (!album.artist) throw lidarrError('LIDARR_BAD_RESPONSE', 'Lidarr lookup returned an album without an artist');
    if (!config.dryRun) {
      const { status } = await send('POST', '/album', { body: additionPayload(album), timeoutMs: SLOW_TIMEOUT_MS });
      if (status !== 201) {
        throw lidarrError('LIDARR_BAD_RESPONSE', `Lidarr answered HTTP ${status} to POST /album instead of 201`);
      }
    }
    return result('added', album);
  }

  async function ensureOnce(releaseGroupId) {
    const id = encodeURIComponent(releaseGroupId);
    const albums = expectList(await get(`/album?foreignAlbumId=${id}`), '/album');
    if (albums.length > 0) {
      const [album] = albums;
      // If Lidarr ignored the filter, this would be some other album of the library.
      const wrong = albums.length > 1 || !Number.isInteger(album?.id)
        || (album.foreignAlbumId !== undefined && album.foreignAlbumId !== releaseGroupId);
      if (wrong) throw lidarrError('LIDARR_BAD_RESPONSE', `Lidarr /album did not return the one album ${releaseGroupId}`);
      return monitorExisting(album);
    }

    const found = expectList(
      await get(`/album/lookup?term=lidarr:${id}`, { timeoutMs: SLOW_TIMEOUT_MS }),
      '/album/lookup',
    );
    if (found.length === 0) return result('unknown');
    const [album] = found;
    if (album.foreignAlbumId !== undefined && album.foreignAlbumId !== releaseGroupId) {
      logger.warn(`Lidarr lookup for ${releaseGroupId} returned a different album; nothing is added`);
      return result('unknown');
    }
    return add(album);
  }

  async function ensureAlbum(releaseGroupId) {
    // An empty filter makes Lidarr return every album.
    if (typeof releaseGroupId !== 'string' || releaseGroupId === '') {
      throw lidarrError('LIDARR_BAD_REQUEST', 'ensureAlbum needs a release group ID');
    }
    try {
      return await ensureOnce(releaseGroupId);
    } catch (error) {
      if (!isAlbumExists(error)) throw error;
      // The album appeared after our first read, for example through an artist refresh.
      return ensureOnce(releaseGroupId);
    }
  }

  return { check, ensureAlbum };
}

module.exports = { createLidarr };
