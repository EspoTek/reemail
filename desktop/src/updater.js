// Self-update from the update server named in build-info.json (updateUrl). CI uploads every
// master build there with latest.txt, a manifest it signs with an Ed25519 key whose public half is below. Nothing the
// server sends is trusted until it is checked: the manifest's signature first, then the SHA-512 of the download
// against the manifest. So the update server and its upload key can withhold an update but never ship code.
//
// Manifest (written by .github/workflows/build.yml):
//
//     <40-hex commit SHA>\n
//     <128-hex SHA-512>  <asset file name>\n      (sha512sum output, one line per asset)
//     signature <128-hex Ed25519 signature>\n
//
// The signature covers every byte before the "signature " line. Each asset is uploaded in parts of under 95 MB
// (<asset>.000, <asset>.001, ...), because Cloudflare, in front of the update server, takes no upload over 100 MB.
// The manifest lists the whole asset and each of its parts; the app downloads the parts in order into one file and
// checks that file's hash.
//
// CI writes build-info.json beside this file for master builds: the commit it was built from, the update server's
// address (the repository variable UPDATE_BASE_URL) and the read key that server wants. Development and pull-request builds have no build-info.json, and their updater stays off, as does a
// Linux install from the .deb (the package manager owns those files; only the AppImage can replace itself).
//
// The app checks at launch, every 30 minutes, and soon after the computer wakes. It offers an update only when the
// newest build is a different commit; one click downloads it, checks it and installs it (update-install.js), and
// the new build starts in this one's place.
import { app, net, powerMonitor } from 'electron';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { checkReplaceable, installUpdate, removeLeftovers } from './update-install.js';

// The public half of the CI secret UPDATE_SIGNING_KEY (raw Ed25519, hex). Changing the key pair strands every build
// already out there, which would reject the new signatures; tools/setup_update_server.sh refuses a mismatch.
const PUBLIC_KEY_HEX = '991ae117f7c4218e69bae92db38ecd8b62bac860ad28c47ff46f4c9b7c8949a5';
const CHECK_EVERY_MS = 30 * 60 * 1000;
const AFTER_WAKE_MS = 60 * 1000;
const MANIFEST_TIMEOUT_MS = 20 * 1000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;

const here = dirname(fileURLToPath(import.meta.url));

// The asset this copy updates from, or null when it cannot update itself.
function assetName() {
  if (process.platform === 'darwin') return `reemail-macos-${process.arch === 'arm64' ? 'arm64' : 'x64'}.zip`;
  if (process.platform === 'win32') return 'reemail-windows-x64-setup.exe';
  if (process.platform === 'linux' && process.env.APPIMAGE) return 'reemail-linux-x86_64.AppImage';
  return null;
}

// { sha, updateUrl, updateKey } for a master build, or null for a development or pull-request build, which has no file.
function readBuildInfo() {
  let text;
  try {
    text = readFileSync(join(here, 'build-info.json'), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const info = JSON.parse(text);
  if (!/^[0-9a-f]{40}$/.test(info.sha)) throw new Error(`build-info.json: "sha" is not a commit: ${info.sha}`);
  if (typeof info.updateUrl !== 'string' || !/^https:\/\/[^/]+\/(?:.*\/)?$/.test(info.updateUrl)) {
    throw new Error(`build-info.json: "updateUrl" is not an https address ending in /: ${info.updateUrl}`);
  }
  if (typeof info.updateKey !== 'string' || !info.updateKey) throw new Error('build-info.json: "updateKey" is missing');
  return info;
}

function publicKey() {
  if (!/^[0-9a-f]{64}$/.test(PUBLIC_KEY_HEX)) throw new Error('updater.js: PUBLIC_KEY_HEX is not an Ed25519 public key');
  // An Ed25519 SubjectPublicKeyInfo is this fixed prefix and the 32-byte key.
  const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(PUBLIC_KEY_HEX, 'hex')]);
  return createPublicKey({ key: der, format: 'der', type: 'spki' });
}

// Checks the signature and reads the manifest: { commit, sha512: Map(asset -> hex) }. Throws on anything else.
export function parseManifest(text, key) {
  const m = /^([\s\S]*\n)signature ([0-9a-f]{128})\n?$/.exec(text);
  if (!m) throw new Error('the update manifest has no signature line');
  const [, body, signature] = m;
  if (!verify(null, Buffer.from(body, 'utf8'), key, Buffer.from(signature, 'hex'))) {
    throw new Error('the update manifest is not signed by the reemail build key');
  }
  const lines = body.slice(0, -1).split('\n');
  const commit = lines.shift();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`the update manifest does not start with a commit: ${commit}`);
  const sha512 = new Map();
  for (const line of lines) {
    const row = /^([0-9a-f]{128}) [ *](\S.*)$/.exec(line);
    if (!row) throw new Error(`the update manifest has a line it should not: ${line}`);
    sha512.set(row[2], row[1]);
  }
  return { commit, sha512 };
}

async function fileSha512(path) {
  const hash = createHash('sha512');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

// What the window shows comes from status(): phase is one of
//   off          no updater in this build (development, pull request, .deb)
//   current      the newest build, or not checked yet
//   available    a newer build is on the server
//   downloading  bytes and total (total is 0 until the server says)
//   installing   verified, being put in place; the new build starts next
//   failed       an update the person asked for did not happen: error says why
export function createUpdater({ onChange }) {
  const info = readBuildInfo();
  const asset = assetName();
  const enabled = info !== null && asset !== null;
  const key = enabled ? publicKey() : null;
  const work = join(app.getPath('temp'), 'reemail-update', String(process.pid));

  let state = { phase: enabled ? 'current' : 'off', latest: null, error: null, bytes: 0, total: 0 };
  let busy = false;
  let timer = null;

  function set(change) {
    state = { ...state, ...change };
    onChange(state);
  }

  async function get(name, timeoutMs, method = 'GET') {
    const res = await net.fetch(new URL(name, info.updateUrl).href, {
      method,
      headers: { 'X-Api-Key': info.updateKey },
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`the update server answered ${res.status} for ${name}`);
    return res;
  }

  // The asset's parts, in order, from the manifest.
  function partsOf(manifest) {
    const parts = [...manifest.sha512.keys()].filter((name) => /^\.\d{3}$/.test(name.slice(asset.length)) && name.startsWith(asset)).sort();
    if (!parts.length) throw new Error(`the update manifest lists no parts of ${asset}`);
    return parts;
  }

  async function fetchManifest() {
    const res = await get('latest.txt', MANIFEST_TIMEOUT_MS);
    const manifest = parseManifest(await res.text(), key);
    if (!manifest.sha512.has(asset)) throw new Error(`the update manifest does not list ${asset}`);
    partsOf(manifest);
    return manifest;
  }

  // A check nobody asked for: a failure is logged and the last good state stays.
  async function check() {
    if (busy || !['current', 'available'].includes(state.phase)) return;
    busy = true;
    try {
      const manifest = await fetchManifest();
      if (manifest.commit === info.sha) set({ phase: 'current', latest: manifest.commit });
      else set({ phase: 'available', latest: manifest.commit });
    } catch (err) {
      console.warn(`reemail: update check failed: ${err.message} (trying again in ${CHECK_EVERY_MS / 60000} minutes)`);
    } finally {
      busy = false;
    }
  }

  async function download(manifest) {
    await rm(work, { recursive: true, force: true });
    await mkdir(work, { recursive: true });
    const path = join(work, asset);
    const parts = partsOf(manifest);
    const sizes = await Promise.all(parts.map(async (part) => {
      const length = (await get(part, MANIFEST_TIMEOUT_MS, 'HEAD')).headers.get('content-length');
      if (length === null) throw new Error(`the update server did not say how big ${part} is`);
      return Number(length);
    }));
    set({ phase: 'downloading', bytes: 0, total: sizes.reduce((a, b) => a + b, 0) });
    let bytes = 0;
    let shown = 0;
    const out = createWriteStream(path);
    for (const part of parts) {
      const body = Readable.fromWeb((await get(part, DOWNLOAD_TIMEOUT_MS)).body);
      body.on('data', (chunk) => {
        bytes += chunk.length;
        // A few updates a second is plenty for a progress line.
        if (bytes - shown > 512 * 1024) {
          shown = bytes;
          set({ bytes });
        }
      });
      await pipeline(body, out, { end: false });
    }
    out.end();
    await new Promise((resolve, reject) => {
      out.once('finish', resolve);
      out.once('error', reject);
    });
    set({ bytes });
    const want = manifest.sha512.get(asset);
    const got = await fileSha512(path);
    if (got !== want) throw new Error(`the download of ${asset} does not match the signed manifest`);
    return path;
  }

  // The one click: always against the newest manifest, since the server keeps only the newest build.
  async function install() {
    if (busy || !['current', 'available', 'failed'].includes(state.phase)) return;
    busy = true;
    try {
      set({ phase: 'downloading', error: null, bytes: 0, total: 0 });
      // Before anything is downloaded: can this copy be replaced at all?
      await checkReplaceable();
      const manifest = await fetchManifest();
      if (manifest.commit === info.sha) {
        set({ phase: 'current', latest: manifest.commit });
        return;
      }
      set({ latest: manifest.commit });
      const path = await download(manifest);
      set({ phase: 'installing' });
      await installUpdate(path);
      // installUpdate has started the new build, or the Windows installer, and this one is quitting.
    } catch (err) {
      console.warn(`reemail: update failed: ${err.stack}`);
      set({ phase: 'failed', error: err.message });
    } finally {
      busy = false;
    }
  }

  function start() {
    if (!enabled) return;
    removeLeftovers().catch((err) => console.warn(`reemail: could not remove what the last update left: ${err.message}`));
    check();
    timer = setInterval(check, CHECK_EVERY_MS);
    powerMonitor.on('resume', () => setTimeout(check, AFTER_WAKE_MS));
  }

  function stop() {
    if (timer) clearInterval(timer);
  }

  return { start, stop, install, status: () => state };
}
