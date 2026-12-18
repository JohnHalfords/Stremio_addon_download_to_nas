For download, go to the [Github page](https://github.com/JohnHalfords/Stremio_addon_download_to_nas).

# Download to NAS - a Stremio add-on

A small self-hosted [Stremio](https://www.stremio.com/) add-on that turns "I want to watch this later" into one click.

For a movie you open in Stremio it lists the releases that torrent add-ons such as **Torrentio** and **TorrentsDB** know about (sorted on seeders, duplicates removed). Clicking a release does **not** play it: the release is sent to **qBittorrent**, a short "Download started" video is shown, and the film downloads in the background. When it is finished, the film is moved into its own folder `Title (Year)` in a folder of your choice, ready to be picked up by a local-files library add-on (for example the companion add-on *Stremio_addon_local_files*).

Typical use: slow streams, few peers, or making sure a film is on the NAS for tomorrow evening.

No npm packages are needed. It is one file: `server.js`.

## How it works

```
Stremio      --> /stream/movie/<imdb>.json   list of releases (all sources merged)
Stremio      --> /dl/<imdb>/<hash>           start the download, play the confirmation video
qBittorrent  --> /done/<hash>                move the finished film (set up once, see below)
```

1. **List.** For the IMDb id Stremio asks for, the add-on asks every configured source (a stream add-on) for its releases, merges them, removes duplicates (same info hash), applies an optional size limit and sorts on seeders. Seeders and size are read from the release title (`👤 49 💾 86.50 GB`). Each release becomes a stream named `⬇ <source>`.
2. **Click.** The stream URL points back to this add-on. It builds a magnet link (with the trackers of the source), adds it to qBittorrent with category `stremio-dl` and the IMDb id as tag, and answers with a 5 second confirmation video. Repeated requests for the same release are ignored.
3. **Finish.** qBittorrent calls `/done/<hash>` when a torrent is complete. Only torrents with category `stremio-dl` are handled. The add-on looks up title and year at Cinemeta, removes the torrent from qBittorrent (the files stay), moves the largest video file (keeping its original file name, so subtitles from the torrent still match) and all `.srt` files into `TARGET_DIR/Title (Year)/` and removes the leftover release folder. Several versions of a film share that folder (a local-files add-on shows each file as a stream of the film). If a file with the same name but a different size is already there, the first 5 characters of the torrent's info hash (for example `a1b2c`) are added at the end of the new file name. The same release a second time is refused.

Note that a finished torrent is removed from qBittorrent, so it **does not keep seeding**.

## Requirements

- Node.js 18 or newer (tested on 22)
- qBittorrent with the WebUI enabled (qBittorrent-nox is fine)
- The add-on and qBittorrent must see the same folder paths (same machine, or the same share mounted at the same path)
- An HTTPS address for the add-on if you use Stremio on other devices (a reverse proxy such as Caddy or nginx)

## Installation

1. **Copy the files** to the server, for example to `/opt/download-addon`. Keep `started.mp4` (the 5 second "Download started" video that is played after a click) in the same folder as `server.js`.

2. **Create the settings file** and keep it private:

   ```bash
   cp .env.example .env
   chmod 600 .env
   nano .env
   ```

   Generate the token with `openssl rand -hex 16`. See [Configuration](#configuration) for all settings.

3. **Try it by hand:**

   ```bash
   set -a; . ./.env; set +a
   node server.js
   ```

   In a second terminal:

   ```bash
   curl -s http://127.0.0.1:8006/YOUR-TOKEN/manifest.json
   curl -s http://127.0.0.1:8006/YOUR-TOKEN/stream/movie/tt0114746.json | head -c 600
   ```

4. **Publish it over HTTPS.** The add-on must be reachable from the device that runs Stremio. Example for Caddy:

   ```
   addon.example.org {
   	handle /YOUR-TOKEN/* {
   		reverse_proxy 127.0.0.1:8006
   	}
   }
   ```

   Use `handle`, not `handle_path`: the add-on checks the token in the path, and `handle_path` would strip it. Check the file with `caddy validate` before you reload.

5. **Run it as a service** (systemd). Copy `download-addon.service` to `/etc/systemd/system/`, adjust the user and the paths, then:

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now download-addon
   sudo journalctl -u download-addon -f
   ```

6. **Tell qBittorrent to report finished downloads.** In the WebUI: *Options > Downloads > Run external program > Run on torrent finished*:

   ```
   curl -s "http://127.0.0.1:8006/YOUR-TOKEN/done/%I"
   ```

   `%I` is replaced by the info hash of the torrent. The command runs for every finished torrent, also for those of other programs; the add-on ignores everything that was not added by itself.

7. **Install the add-on in Stremio** with the manifest URL, on a PC (browser or app):

   ```
   https://addon.example.org/YOUR-TOKEN/manifest.json
   ```

   The Android TV app cannot install add-ons, but add-ons installed on another device are synchronised to it.

## Configuration

All settings are environment variables (see `.env.example`).

| Variable | Default | Meaning |
|---|---|---|
| `TOKEN` | *(required)* | Secret that is part of every URL. The add-on does not start without it. |
| `BASE_URL` | `http://127.0.0.1:<PORT>` | Public URL of the add-on, without token and trailing slash. Stream URLs are built from it. |
| `PORT` | `8006` | Port the add-on listens on. |
| `QB_URL` | `http://127.0.0.1:8080` | qBittorrent WebUI address. |
| `QB_USER`, `QB_PASS` | empty | qBittorrent WebUI login. |
| `SAVE_PATH` | `/downloads/incoming` | Where qBittorrent downloads to. |
| `TARGET_DIR` | `/downloads/movies` | Where finished films are moved to (one folder per film). |
| `MAX_GB` | `0` (no limit) | Hide releases bigger than this many GB, for all sources. |
| `TORRENTIO` | `https://torrentio.strem.fun` | Base URL of the Torrentio add-on, optionally with your own options (sort order, providers, filters). |
| `TORRENTSDB` | `https://torrentsdb.com` | Base URL of the TorrentsDB add-on. |

The base URL of a source is its manifest URL without `/manifest.json`. If the value contains a `|` (several options), put it between single quotes in `.env`; otherwise the shell cuts the line at the pipe when you load the file by hand. systemd removes the quotes itself.

### Adding another source

Any Stremio add-on that answers `/stream/movie/<imdb>.json` with torrent streams (an `infoHash` per stream) can be added to the `SOURCES` list in `server.js`. Streams without an `infoHash` (for example debrid links) are ignored.

## Security

- Stremio cannot log in to an add-on, so the secret token is part of the URL path. Use a long random token and HTTPS. Anyone who knows the URL can start downloads on your server.
- The token also ends up in the logs of your reverse proxy. Do not publish those logs or the manifest URL.
- Keep `.env` private (`chmod 600`). Do not commit it.
- Only torrents with category `stremio-dl` are ever moved or removed, and the recursive clean-up only works inside `SAVE_PATH`.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `{}` as answer | Wrong or missing token in the URL. |
| Streams appear but a click gives a playback error | The stream URL points to the wrong address: check `BASE_URL`. The error text is in `journalctl -u download-addon`. |
| `qBittorrent login failed` | Wrong `QB_URL`, user or password. |
| `qBittorrent add failed: 200 Fails.` | The torrent is already in qBittorrent (or the magnet is invalid). |
| The film stays in the download folder | The *Run on torrent finished* command is not set, or the service was down at that moment. Run `curl -s http://127.0.0.1:8006/YOUR-TOKEN/done/<info hash>` by hand. |
| `Target already exists` | The same release (same file name and size) is already in the folder of that film; nothing was moved or deleted. |
| Everything works by hand but not as a service | systemd does not read `.env` by itself: use `EnvironmentFile=` in the service. |

## Disclaimer

This add-on does not host, index or distribute any content. It only passes release lists from add-ons you configure yourself to your own qBittorrent. You are responsible for what you download and for complying with the copyright laws of your country; only download what you have the right to download.

## License

MIT - see `LICENSE`.

Author: John Halfords and Claude (Anthropic)
