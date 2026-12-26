# roon2lidarr

roon2lidarr is a Roon extension. It watches your Roon library. When you add an album in Roon, it asks Lidarr to monitor and download that one album.

## How it works

1. The program pairs with your Roon Core and reads the list of albums in your library.
2. The first complete scan records all albums as the **baseline**. **The program never sends baseline albums to Lidarr.**
3. A later scan treats each album that the program does not know as **new**. Roon sometimes changes the artist credit of a known album ("A" becomes "A / B"), so an album with the same title and an artist in common with a known album is not new. Thus, if you add a different album with the same title by the same artist (for example, a second album with the title "Weezer"), the program does not send it to Lidarr. Add it in Lidarr yourself.
4. For each new album, the program finds the matching release group in MusicBrainz. The title and the artist must both agree.
5. The program then makes sure that Lidarr monitors that album:
   - If Lidarr does not have the album, the program adds it and starts a search.
   - If Lidarr has the album but does not monitor it, the program starts a search and then monitors it.
   - If Lidarr already monitors the album or has files for it, the program changes nothing.
6. If the program adds a new artist, Lidarr monitors only that one album. It does not monitor the other albums or future albums.

The program scans the library every 24 hours. It processes waiting albums every 60 minutes.

- If MusicBrainz or Lidarr does not have the album, the program tries again after 7 days.
- If an error occurs, the program tries again after 1 hour. It doubles this time after each attempt, up to 24 hours.

When the program is not sure, it does nothing and writes a log message.

## Requirements

- A Roon Core in the same local network
- Lidarr and its API key
- Docker, or Node.js 22 or later

If you used an earlier version of this program, read [Upgrade from version 1](#upgrade-from-version-1) first.

## Install with Docker

Use a Linux host, for example a home server or a NAS. The container uses the host network, because Roon discovery uses multicast.

```sh
git clone https://github.com/jtatknox/roon2lidarr.git
cd roon2lidarr
cp .env.example .env      # then edit .env
docker compose up -d --build
docker compose logs -f
```

Then [authorize the extension in Roon](#authorize-the-extension-in-roon).

The program keeps its data in the `data` folder, next to `compose.yaml`. The container sees this folder as `/data`. The container runs as root, because a NAS often lets only root use the files in a shared folder. After you change `.env` or `compose.yaml`, run `docker compose up -d` again. `docker compose restart` does not read these files again.

The container runs the code of the `roon2lidarr` folder. After an update, `docker compose restart` is sufficient. If the update changed `package.json` or `Dockerfile`, run `docker compose up -d --build`.

## Install without Docker

```sh
git clone https://github.com/jtatknox/roon2lidarr.git
cd roon2lidarr
npm ci --omit=dev
cp .env.example .env      # then edit .env
node --env-file=.env index.js
```

`node --env-file=.env` reads your settings from `.env`. `npm start` does not read this file. It uses only the variables of your shell.

The program keeps its data in the `data` folder. Run the command from the `roon2lidarr` folder.

## Authorize the extension in Roon

1. Open Roon.
2. Go to **Settings → Extensions**.
3. Find **Roon to Lidarr** and click **Enable**.

The program then starts the first scan. It saves the authorization, so you do this only once.

## Configuration

An empty value is the same as no value. If a value has a wrong format (for example, text instead of a number), the program stops and names the variable. If Lidarr does not have the root folder or a profile, or refuses the API key, the program writes an error to the log and continues to run. It sends nothing to Lidarr until the setting is correct.

| Variable | Default | Meaning |
|---|---|---|
| `LIDARR_API_KEY` | none (required) | API key of Lidarr (Settings → General) |
| `LIDARR_URL` | `http://synology.local:8686` | Address of Lidarr. It can contain a base path, such as `/lidarr` |
| `LIDARR_ROOT_FOLDER` | `/data/media/music` | Root folder for new artists, as Lidarr sees it |
| `LIDARR_QUALITY_PROFILE` | `1` | ID of the quality profile for new artists |
| `LIDARR_METADATA_PROFILE` | `1` | ID of the metadata profile for new artists |
| `MUSICBRAINZ_URL` | `https://musicbrainz.org` | Address of the MusicBrainz server |
| `MUSICBRAINZ_CONTACT` | `https://github.com/jtatknox/roon2lidarr` | Contact that the program sends to MusicBrainz |
| `DATA_DIR` | `./data` | Folder for the data of the program. `compose.yaml` sets it to `/data`, which is the `data` folder |
| `IMPORT_DIR` | the program folder | Folder with the `album_cache.json` of version 1. `compose.yaml` sets it to `/project`, which is the `roon2lidarr` folder |
| `SCAN_INTERVAL_HOURS` | `24` | Hours between two library scans |
| `RETRY_DAYS` | `7` | Days before the program tries a "not found" album again |
| `MAX_NEW_ALBUMS` | `100` | Largest number of new albums in one scan. `0` means no limit |
| `DRY_RUN` | `false` | `true`, `1` or `yes`: test run. `false`, `0` or `no`: normal run |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |

`.env.example` sets `DRY_RUN=true`, so that your first run is a test.

## First test with DRY_RUN=true

In a dry run, the program reads from Roon, MusicBrainz and Lidarr, but it changes nothing in Lidarr. It does not save new albums or results. It does save the Roon authorization, and the album list that it migrates from version 1.

1. Set `DRY_RUN=true` and `SCAN_INTERVAL_HOURS=1` in `.env`.
2. Start the program.
3. Find the Lidarr line in the log. `Lidarr <version> is ready` means that your Lidarr settings are correct. `Cannot use Lidarr: ...` tells you what is wrong. In that case, correct `.env` and start the program again.
4. Authorize the program in Roon.
5. Wait until the log shows `First scan: recorded ... albums as the baseline`.
6. Add one album to your Roon library. Do not restart the program. A restart in a dry run forgets the scan.
7. Wait for the next scan. This can take up to 2 hours.
8. Read the log. It shows the MusicBrainz match and the action for Lidarr.
9. Set `DRY_RUN=false`, remove `SCAN_INTERVAL_HOURS=1`, and start the program again (`docker compose up -d`, or `node --env-file=.env index.js`).

On a new installation, the first normal run records a new baseline. This baseline contains your test album, so the program does not send it to Lidarr.

## MAX_NEW_ALBUMS protection

A scan can suddenly find very many new albums. This occurs, for example, when you add a large folder to Roon. To prevent a flood of downloads, the program does not add any of these albums if their number is larger than `MAX_NEW_ALBUMS`. It writes an error, and it finds the same albums again at the next scan.

You then have two choices:

- **Send the albums to Lidarr.** Set `MAX_NEW_ALBUMS` to a number that is not smaller than the number in the error, and start the program again.
- **Do not send them.** Make a new baseline. Stop the program, delete `data/album_cache.json`, and start the program. The new baseline contains all albums. The program also forgets the albums that wait for a retry.

## Upgrade from version 1

The program finds the old album list itself. Version 1 kept `album_cache.json` in the `roon2lidarr` folder, and version 2 keeps its data in `roon2lidarr/data`. If `data` contains no album list, version 2 reads the old file from the `roon2lidarr` folder and converts it.

1. Stop the old version: `docker compose down`, or stop the Node.js process.
2. Copy `album_cache.json` to a safe place outside the `roon2lidarr` folder.
3. Note your settings. Version 1 users often wrote the API key into `compose.yaml`.
4. Get the new code (`git pull`). If Git refuses because you changed a file, restore that file with `git checkout -- <file>`, then pull again.
5. Make sure that `album_cache.json` is still in the `roon2lidarr` folder. Git can remove it in step 4. If it is not there, put your copy back.
6. Run `cp .env.example .env`. Write your settings into `.env`, and keep `DRY_RUN=true`.
7. Start the program: `docker compose up -d --build --force-recreate`, or `npm ci --omit=dev` and then `node --env-file=.env index.js`.
8. **Read the log before you continue.** It must show `Migrated version 1 state file with ... albums`, `Wrote the migrated list` and `Lidarr <version> is ready`. The program then processes the albums that version 1 did not complete. There can be many of them, and `MAX_NEW_ALBUMS` does not limit them.
9. In Roon, go to **Settings → Extensions**. Remove the old **Roon-Lidarr Integration** extension, because its token was public. Then enable **Roon to Lidarr**.
10. Delete the old `config.json` file, if it is still in the `roon2lidarr` folder.
11. If the list of albums in the log is correct, set `DRY_RUN=false` and start the program again.

The program writes the new list to `data/album_cache.json` and a copy of the old list to `data/album_cache.v1.json` immediately, also in a dry run. After that, it does not read the old file again, and the log shows `Album list: ...` at each start. To migrate again, stop the program, delete these two files from `data`, and start the program.

If the log shows `Found no album list: ...`, the program did not find the old list. Put `album_cache.json` into the `roon2lidarr` folder and start the program again. If it shows `The version 1 list ... is not imported`, the program made a new list before it found the old one. Stop the program, delete `data/album_cache.json`, and start the program again.

If the list in step 8 contains albums that you do not want, do not set `DRY_RUN=false`. Stop the program, delete `data/album_cache.json` and start the program. It then makes a new baseline. Keep `data/album_cache.v1.json`, because it prevents a second migration.

## Problem solving

To see the log with Docker, run `docker compose logs -f`. For more detail, set `LOG_LEVEL=debug`.

| Problem | What to do |
|---|---|
| The extension does not appear in Roon | Run the program in the same network as the Roon Core. With Docker, keep `network_mode: host`. Docker Desktop on macOS and Windows often blocks Roon discovery. Run the program without Docker there. |
| The program cannot reach Lidarr | Use an IP address in `LIDARR_URL`, for example `http://192.168.1.10:8686`. The container cannot resolve `.local` names. |
| Lidarr refuses the API key | Copy the key again from Lidarr (Settings → General). |
| The root folder or a profile is wrong | The error lists the values that Lidarr has. Use one of them. |
| MusicBrainz is busy | This is normal. The program waits and tries again. |
| An album is "not found" | The program did not find a safe match in MusicBrainz, or Lidarr does not know it. The program tries again after `RETRY_DAYS`. You can also add the album in Lidarr yourself. |
| The log names `MAX_NEW_ALBUMS` | Read [MAX_NEW_ALBUMS protection](#max_new_albums-protection). |
| The state file is damaged and the program stops | The program does not change the file. Repair the file, or restore a copy. If you delete it, the program makes a new baseline. |
| `The file changed after the start` | You changed the album list while the program was running. The program does not write over your file. Start the program again. |
| You want to authorize the extension again | Stop the program, delete `roon-state.json` in the data folder, and start the program. |

## Development

```sh
npm ci
npm test
```

The tests do not use the network. The program has two runtime dependencies: `node-roon-api` and `node-roon-api-browse`.

## License

[MIT](LICENSE)
