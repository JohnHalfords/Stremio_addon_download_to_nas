/*
 * Download to NAS - a Stremio add-on
 * ==================================
 *
 * What it does
 * ------------
 * For a movie opened in Stremio this add-on lists the releases that torrent
 * add-ons such as Torrentio and TorrentsDB know about, sorted on seeders.
 * Clicking a release does NOT play the film: the release is handed to
 * qBittorrent, a short confirmation video ("Download started") is played and
 * the film downloads in the background. When qBittorrent reports the download
 * as finished it calls this add-on again (/done/<hash>). The add-on then moves
 * the film into its own folder "Title (Year)" in the target folder, ready to be
 * picked up by a local-files library add-on. The file name itself is not changed;
 * several versions of the same film share the folder.
 *
 * Flow
 * ----
 *   Stremio      --> /stream/movie/<imdb>.json   list of releases (sources merged)
 *   Stremio      --> /dl/<imdb>/<hash>           start the download + confirmation video
 *   qBittorrent  --> /done/<hash>                move the finished film (see README)
 *
 * Security
 * --------
 * Stremio cannot log in to an add-on, so a secret TOKEN is part of every URL
 * path. A request with another token only gets an empty 404 answer.
 *
 * Requires Node.js 18 or newer (global fetch, FormData and AbortSignal.timeout).
 * No npm packages are needed.
 *
 * Author: John Halfords and Claude (Anthropic)
 * License: MIT
 */
'use strict';

const http = require('http');
const fs = require('fs');
const nodePath = require('path');   // not named "path": the request handler has a variable with that name

// ---------------------------------------------------------------------------
// Configuration - every value comes from an environment variable (see .env.example)
// ---------------------------------------------------------------------------
const PORT = process.env.PORT || 8006;

// Secret that is part of every URL. Without it the add-on refuses to start,
// so it can never run with a guessable default.
const TOKEN = process.env.TOKEN;
if (!TOKEN) {
  console.error('TOKEN is not set');
  process.exit(1);
}

// Public base URL of this add-on (no token, no trailing slash). The stream URLs
// that Stremio receives are built from it, so it must be reachable from the
// device that runs Stremio.
const BASE_URL = process.env.BASE_URL || `http://127.0.0.1:${PORT}`;

// qBittorrent WebUI
const QB_URL = process.env.QB_URL || 'http://127.0.0.1:8080';
const QB_USER = process.env.QB_USER || '';
const QB_PASS = process.env.QB_PASS || '';

// Folders. qBittorrent downloads into SAVE_PATH; finished films are moved to
// TARGET_DIR. Both are paths on the machine that runs qBittorrent AND this add-on.
const SAVE_PATH = process.env.SAVE_PATH || '/downloads/incoming';
const TARGET_DIR = process.env.TARGET_DIR || '/downloads/movies';

// Optional size limit in GB for the listed releases (0 = no limit)
const MAX_GB = parseFloat(process.env.MAX_GB || '0');

// Releases come from these stream add-ons. The base URL of an add-on is its
// manifest URL without "/manifest.json" (it may contain options, e.g. a sort order).
// To add a source, add a line here and (optionally) a variable in .env.
const SOURCES = [
  { name: 'Torrentio', base: process.env.TORRENTIO || 'https://torrentio.strem.fun' },
  { name: 'TorrentsDB', base: process.env.TORRENTSDB || 'https://torrentsdb.com' }
];

// File types that count as "the film" inside a torrent
const VIDEO_EXT = ['.mkv', '.mp4', '.avi'];

// The short confirmation video that is played after a click (included in the repository)
const CONFIRMATION_VIDEO = __dirname + '/started.mp4';

// The manifest tells Stremio what this add-on offers: only streams, for movies
const manifest = {
  id: 'local.download.addon',
  version: '1.1.0',
  name: 'Download to NAS',
  description: 'Pick a release from torrent add-ons and download it to your NAS',
  resources: ['stream'],
  types: ['movie'],
  idPrefixes: ['tt'],
  catalogs: []
};

// ---------------------------------------------------------------------------
// Release lists
// ---------------------------------------------------------------------------

// Fetch the releases of ONE source. A failing source returns an empty list
// instead of an error, so the other sources keep working.
async function fetchFromSource(source, imdbId) {
  try {
    const r = await fetch(`${source.base}/stream/movie/${imdbId}.json`, {
      signal: AbortSignal.timeout(10000)   // a slow source must not hold everything up
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    return (data.streams || [])
      .filter(s => s.infoHash)             // only torrents; debrid links have no infoHash
      .map(s => ({ ...s, source: source.name }));
  } catch (e) {
    console.error(`${source.name}: ${e.message}`);
    return [];
  }
}

// Seeders and size are part of the title, e.g. "👤 49 💾 86.50 GB ⚙️ 1337x"
function parseTitle(title) {
  const seeders = parseInt((/👤\s*(\d+)/.exec(title) || [])[1] || '0', 10);
  const sz = /💾\s*([\d.]+)\s*(MB|GB|TB)/i.exec(title);
  const factor = { MB: 1 / 1024, GB: 1, TB: 1024 };
  const sizeGB = sz ? parseFloat(sz[1]) * factor[sz[2].toUpperCase()] : 0;
  return { seeders, sizeGB };
}

// All sources in parallel, merged, duplicates removed, most seeders first
async function fetchReleases(imdbId) {
  const lists = await Promise.all(SOURCES.map(s => fetchFromSource(s, imdbId)));
  const seen = new Set();
  const all = [];
  for (const s of lists.flat()) {
    const hash = s.infoHash.toLowerCase();
    if (seen.has(hash)) continue;          // same release from two sources: keep the first
    seen.add(hash);
    all.push({ ...s, ...parseTitle(s.title || '') });
  }
  return all
    .filter(r => !MAX_GB || r.sizeGB <= MAX_GB)
    .sort((a, b) => b.seeders - a.seeders || a.sizeGB - b.sizeGB);   // ties: smaller first
}

// Turn the releases into Stremio streams. The "url" points back to this add-on:
// opening it starts the download (see startDownload).
async function getStreams(imdbId) {
  return (await fetchReleases(imdbId)).map(s => ({
    name: `⬇ ${s.source}`,                 // shows where the release comes from
    title: s.title,                        // keeps size and seeders visible
    url: `${BASE_URL}/${TOKEN}/dl/${imdbId}/${s.infoHash}`
  }));
}

// ---------------------------------------------------------------------------
// qBittorrent
// ---------------------------------------------------------------------------

// Build a magnet link including the trackers that the source lists
function buildMagnet(release) {
  const trackers = (release.sources || [])
    .filter(s => s.startsWith('tracker:'))
    .map(s => '&tr=' + encodeURIComponent(s.slice('tracker:'.length)));
  const name = release.behaviorHints?.filename || release.infoHash;
  return `magnet:?xt=urn:btih:${release.infoHash}&dn=${encodeURIComponent(name)}${trackers.join('')}`;
}

// Log in to the WebUI; the session cookie (SID) is only returned on success
async function qbLogin() {
  const r = await fetch(`${QB_URL}/api/v2/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: QB_USER, password: QB_PASS })
  });
  const cookie = r.headers.get('set-cookie');
  if (!r.ok || !cookie) throw new Error('qBittorrent login failed');
  return cookie.split(';')[0];             // keep only "SID=..."
}

// Add the magnet. Category and tag let the finish step recognise our own
// torrents (and know which film they are): the category keeps torrents of other
// programs (Sonarr, Radarr...) out of the move, the tag holds the IMDb id.
async function qbAdd(magnet, imdbId) {
  const sid = await qbLogin();
  const form = new FormData();
  form.append('urls', magnet);
  form.append('savepath', SAVE_PATH);
  form.append('category', 'stremio-dl');
  form.append('tags', imdbId);
  const r = await fetch(`${QB_URL}/api/v2/torrents/add`, {
    method: 'POST',
    headers: { Cookie: sid },
    body: form
  });
  const text = (await r.text()).trim();
  if (!r.ok || text !== 'Ok.') throw new Error(`qBittorrent add failed: ${r.status} ${text}`);
}

async function qbGet(sid, endpoint) {
  const r = await fetch(`${QB_URL}/api/v2/${endpoint}`, { headers: { Cookie: sid } });
  if (!r.ok) throw new Error(`qBittorrent ${endpoint}: HTTP ${r.status}`);
  return r.json();
}

async function qbPost(sid, endpoint, params) {
  const r = await fetch(`${QB_URL}/api/v2/${endpoint}`, {
    method: 'POST',
    headers: { Cookie: sid, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params)
  });
  if (!r.ok) throw new Error(`qBittorrent ${endpoint}: HTTP ${r.status}`);
}

// ---------------------------------------------------------------------------
// Starting a download (called when a release is clicked in Stremio)
// ---------------------------------------------------------------------------

// hash -> promise of the add operation. Players often request the same URL twice
// in quick succession; a second request waits for the first one instead of
// adding the torrent again (qBittorrent answers "Fails." for a duplicate).
const started = new Map();

async function startDownload(req, res, imdbId, hash) {
  if (!started.has(hash)) {
    const job = (async () => {
      // Look the release up again: validates the hash and gives us the trackers
      const release = (await fetchReleases(imdbId)).find(s => s.infoHash.toLowerCase() === hash);
      if (!release) throw new Error('Unknown release');
      await qbAdd(buildMagnet(release), imdbId);
      console.log(`Download started: ${imdbId} ${hash}`);
    })();
    started.set(hash, job);
    job.catch(() => started.delete(hash));   // after a failure a new click may try again
  }
  await started.get(hash);                   // a second request waits for the same result
  sendVideo(req, res);
}

// ---------------------------------------------------------------------------
// Finishing a download (called by qBittorrent when a torrent is complete)
// ---------------------------------------------------------------------------

// Title and year of a film at Cinemeta (the metadata source Stremio itself uses)
async function getTitleYear(imdbId) {
  const r = await fetch(`https://v3-cinemeta.strem.io/meta/movie/${imdbId}.json`, {
    signal: AbortSignal.timeout(10000)
  });
  if (!r.ok) throw new Error(`Cinemeta HTTP ${r.status}`);
  const meta = (await r.json()).meta;
  const year = /\d{4}/.exec(meta?.year || meta?.releaseInfo || '');
  if (!meta?.name || !year) throw new Error(`No title/year at Cinemeta for ${imdbId}`);
  return { title: meta.name, year: year[0] };
}

// Characters that are not allowed in file names on a network share are replaced or removed
function safeName(s) {
  return s.replace(/:/g, ' -').replace(/[<>"/\\|?*]/g, '')
    .replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
}

async function finishDownloadNow(hash) {
  const sid = await qbLogin();
  // Only torrents added by this add-on (category stremio-dl) are touched
  const list = await qbGet(sid, `torrents/info?hashes=${hash}&category=stremio-dl`);
  if (!list.length) return 'Nothing to do';
  const torrent = list[0];
  if (torrent.progress < 1) throw new Error('Torrent is not complete yet');

  // The IMDb id was added as a tag when the download was started
  const imdbId = (/tt\d+/.exec(torrent.tags || '') || [])[0];
  if (!imdbId) throw new Error('No IMDb tag on torrent');

  // The main video is the largest video file in the torrent
  const files = await qbGet(sid, `torrents/files?hash=${hash}`);
  const video = files
    .filter(f => VIDEO_EXT.includes(nodePath.extname(f.name).toLowerCase()))
    .sort((a, b) => b.size - a.size)[0];
  if (!video) throw new Error('No video file found in torrent');
  const source = nodePath.join(torrent.save_path, video.name);

  // The film goes into a folder "Title (Year)". Several versions of a film share
  // that folder (a local-files add-on shows each file as a stream of the film).
  // The file name is NOT changed, so subtitles that come with the torrent keep
  // matching the name of the video.
  const { title, year } = await getTitleYear(imdbId);
  const destDir = nodePath.join(TARGET_DIR, safeName(`${title} (${year})`));
  const fileName = nodePath.basename(video.name);
  let dest = nodePath.join(destDir, fileName);
  if (fs.existsSync(dest)) {
    // Same name and same size: the same release was moved here before, do not create a second copy
    if (fs.statSync(dest).size === video.size) throw new Error(`Target already exists: ${dest}`);
    // Same name but a different file: add the first 5 characters of the info hash at the end of the name
    const p = nodePath.parse(fileName);
    dest = nodePath.join(destDir, `${p.name} ${hash.slice(0, 5)}${p.ext}`);
    if (fs.existsSync(dest)) throw new Error(`Target already exists: ${dest}`);
  }

  // Remove the torrent from qBittorrent first (the files are kept), so no file is
  // still in use when it is moved. This also means the torrent no longer seeds.
  await qbPost(sid, 'torrents/delete', { hashes: hash, deleteFiles: 'false' });
  await new Promise(r => setTimeout(r, 2000));

  const folderIsNew = !fs.existsSync(destDir);
  await fs.promises.mkdir(destDir, { recursive: true });
  try {
    await fs.promises.rename(source, dest);
  } catch (e) {
    if (folderIsNew) await fs.promises.rmdir(destDir).catch(() => {});   // do not leave an empty folder behind
    throw e;
  }

  // Move all subtitles of this torrent (loose or in a Subs folder) into the new
  // folder. This must happen before the release folder is removed below.
  for (const f of files.filter(f => f.name.toLowerCase().endsWith('.srt'))) {
    let target = nodePath.join(destDir, nodePath.basename(f.name));
    // Same file name in two sub folders: add a counter instead of overwriting
    for (let i = 2; fs.existsSync(target); i++) {
      const p = nodePath.parse(f.name);
      target = nodePath.join(destDir, `${p.name} (${i})${p.ext}`);
    }
    try {
      await fs.promises.rename(nodePath.join(torrent.save_path, f.name), target);
    } catch (e) {
      console.error(`Subtitle not moved: ${f.name}: ${e.message}`);   // must not stop the film
    }
  }

  // Multi-file torrent: remove the leftover release folder, but only inside the
  // download folder (a safety check, because this deletes recursively)
  if (video.name.includes('/')) {
    const dir = nodePath.join(torrent.save_path, video.name.split('/')[0]);
    if (nodePath.resolve(dir).startsWith(nodePath.resolve(SAVE_PATH) + nodePath.sep)) {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  }
  console.log(`Moved to ${dest}`);
  return `Moved to ${dest}`;
}

// Run one finish job at a time, so two torrents completing together cannot get in each other's way
let finishQueue = Promise.resolve();
function finishDownload(hash) {
  const job = finishQueue.then(() => finishDownloadNow(hash));
  finishQueue = job.catch(() => {});       // a failed job must not block the next one
  return job;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function send(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',    // needed for Stremio Web
    'Access-Control-Allow-Headers': '*'
  });
  res.end(JSON.stringify(body));
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
  res.end(text);
}

// Serve the short confirmation video, including HTTP range support (video
// players ask for byte ranges and some refuse a server that ignores them)
function sendVideo(req, res) {
  const size = fs.statSync(CONFIRMATION_VIDEO).size;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0, end = size - 1, status = 200;
  if (range) {
    status = 206;
    if (range[1] === '') {                 // "bytes=-500" means: the last 500 bytes
      start = Math.max(size - parseInt(range[2], 10), 0);
    } else {
      start = parseInt(range[1], 10);
      if (range[2] !== '') end = Math.min(parseInt(range[2], 10), size - 1);
    }
  }
  if (start > end) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` });
    return res.end();
  }
  const headers = {
    'Content-Type': 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1,
    'Access-Control-Allow-Origin': '*'
  };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();   // HEAD asks for the headers only
  fs.createReadStream(CONFIRMATION_VIDEO, { start, end }).pipe(res);
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, {});   // browser preflight
  const url = decodeURIComponent(req.url.split('?')[0]);
  const prefix = `/${TOKEN}`;
  if (!url.startsWith(prefix)) return send(res, 404, {});    // wrong token = nothing
  const path = url.slice(prefix.length);

  try {
    if (path === '/manifest.json') return send(res, 200, manifest);
    const m = path.match(/^\/stream\/movie\/(tt\d+)\.json$/);
    if (m) return send(res, 200, { streams: await getStreams(m[1]) });
    const d = path.match(/^\/dl\/(tt\d+)\/([0-9a-f]{40})$/i);
    if (d) return await startDownload(req, res, d[1], d[2].toLowerCase());
    const f = path.match(/^\/done\/([0-9a-f]{40})$/i);
    if (f) return sendText(res, 200, await finishDownload(f[1].toLowerCase()));
    send(res, 404, {});
  } catch (e) {
    console.error(e.message);
    // Errors of the download and finish steps are returned as text, so they show
    // up as a playback error in Stremio or in the output of curl
    if (path.startsWith('/dl/') || path.startsWith('/done/')) return sendText(res, 500, e.message);
    send(res, 200, { streams: [] });       // Stremio prefers an empty list over an error
  }
}).listen(PORT, () => console.log(`Listening on ${PORT}`));
