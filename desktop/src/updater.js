// Self-update from the update server named in build-info.json (updateUrl), with electron-updater, which downloads only
// the parts of a new build that changed (a few MB instead of the whole 110 MB app; macOS zips and the Windows installer
// carry a .blockmap beside them, the AppImage one inside it). Nothing the server sends is trusted until it is checked.
//
// The server, as CI publishes it (.github/workflows/build.yml):
//
//     latest-mac.yml, latest.yml (Windows), latest-linux.yml   electron-builder's update info for the newest build:
//                                                               its version and the SHA-512 and size of each file.
//                                                               CI signs each with an Ed25519 key whose public half is
//                                                               below, as a last line "# signature <128 hex>".
//     <version>/<file>, <version>/<file>.blockmap              the build's files, one folder per version. Old
//                                                               folders keep their .blockmap for the next diff.
//
// SignedProvider reads the channel file, checks its signature, and only then hands it to electron-updater, which
// checks every file it downloads (or rebuilds from the old one) against the SHA-512 in it. So the update server and
// its upload key can withhold an update but never ship code. On macOS, Squirrel.Mac also refuses an app not signed
// by the same Developer ID as this one.
//
// CI writes build-info.json beside this file for master builds: the update server's address (the repository
// variable UPDATE_BASE_URL) and the read key that server wants. Development and pull-request builds have no
// build-info.json, and their updater stays off, as does a Linux install from the .deb (the package manager owns
// those files; only the AppImage can replace itself). Versions are 0.1.<CI run number>, so a newer build always
// has a higher version.
//
// The app checks at launch, every 30 minutes, and soon after the computer wakes. It offers an update only when the
// newest build has a higher version; one click downloads it, checks it and installs it, and the new build starts in
// this one's place.
import { app, powerMonitor } from 'electron';
import electronUpdater from 'electron-updater';
import yaml from 'js-yaml';
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// Electron's own fs reads .asar files as folders, so removing an app bundle with it stops at its app.asar. The
// original fs sees them as the plain files they are.
import originalFs from 'original-fs';

const { AppImageUpdater, MacUpdater, NsisUpdater, Provider } = electronUpdater;

// The public half of the CI secret UPDATE_SIGNING_KEY (raw Ed25519, hex). Changing the key pair strands every build
// already out there, which would reject the new signatures; tools/setup_update_server.sh refuses a mismatch.
const PUBLIC_KEY_HEX = '991ae117f7c4218e69bae92db38ecd8b62bac860ad28c47ff46f4c9b7c8949a5';
const CHECK_EVERY_MS = 30 * 60 * 1000;
const AFTER_WAKE_MS = 60 * 1000;

const here = dirname(fileURLToPath(import.meta.url));

// The updater and channel file for this copy, or null when it cannot update itself.
function platformUpdater() {
  if (process.platform === 'darwin') return { Updater: MacUpdater, channel: 'latest-mac.yml' };
  if (process.platform === 'win32') return { Updater: NsisUpdater, channel: 'latest.yml' };
  if (process.platform === 'linux' && process.env.APPIMAGE) return { Updater: AppImageUpdater, channel: 'latest-linux.yml' };
  return null;
}

// { updateUrl, updateKey } for a master build, or null for a development or pull-request build, which has no file.
function readBuildInfo() {
  let text;
  try {
    text = readFileSync(join(here, 'build-info.json'), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const info = JSON.parse(text);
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

// Checks a channel file's signature and reads it as electron-updater's UpdateInfo. Throws on anything else.
export function parseChannelFile(text, key) {
  const m = /^([\s\S]*\n)# signature ([0-9a-f]{128})\n$/.exec(text);
  if (!m) throw new Error('the update info has no signature line');
  const [, body, signature] = m;
  if (!verify(null, Buffer.from(body, 'utf8'), key, Buffer.from(signature, 'hex'))) {
    throw new Error('the update info is not signed by the reemail build key');
  }
  const info = yaml.load(body);
  if (!/^\d+\.\d+\.\d+$/.test(info.version)) throw new Error(`the update info has no version: ${info.version}`);
  if (!Array.isArray(info.files) || !info.files.length) throw new Error('the update info lists no files');
  for (const file of info.files) {
    // A plain file name, so it can only point into this version's folder.
    if (typeof file.url !== 'string' || !/^[A-Za-z0-9._-]+$/.test(file.url)) {
      throw new Error(`the update info lists a file it should not: ${file.url}`);
    }
    if (typeof file.sha512 !== 'string' || !file.sha512) throw new Error(`the update info has no SHA-512 for ${file.url}`);
  }
  return info;
}

// electron-updater's way in for an update server of our own: where the update info is and what it says, and where a
// version's files are. The .blockmap of the version this copy has comes from that version's folder (the default:
// electron-updater swaps the version in the new file's address for the old one).
class SignedProvider extends Provider {
  constructor(options, _updater, runtimeOptions) {
    super(runtimeOptions);
    this.base = new URL(options.url);
    this.channel = options.channel;
    this.key = options.key;
  }

  async getLatestVersion() {
    const url = new URL(this.channel, this.base);
    const text = await this.httpRequest(url);
    if (text === null) throw new Error(`the update server sent nothing for ${url.pathname}`);
    return parseChannelFile(text, this.key);
  }

  resolveFiles(updateInfo) {
    const folder = new URL(`${updateInfo.version}/`, this.base);
    return updateInfo.files.map((info) => ({ url: new URL(info.url, folder), info }));
  }
}

// The updater before this one (up to 0.1.0) left the copy it replaced, and any download it stopped, behind. A build
// it installed removes them at its first start. One-time: the next commit takes this out again, once the update
// server's latest.txt (which only that updater reads) points at this build for good.
async function removeOldUpdaterLeftovers() {
  await originalFs.promises.rm(join(app.getPath('temp'), 'reemail-update'), { recursive: true, force: true });
  if (process.platform === 'darwin') {
    // /Applications/reemail.app from /Applications/reemail.app/Contents/MacOS/reemail.
    const bundle = dirname(dirname(dirname(process.execPath)));
    await originalFs.promises.rm(join(dirname(bundle), '.reemail-update'), { recursive: true, force: true });
  }
}

// What the window shows comes from status(): phase is one of
//   off          no updater in this build (development, pull request, .deb)
//   current      the newest build, or not checked yet
//   available    a newer build is on the server
//   downloading  bytes and total (total is 0 until known)
//   installing   downloaded and checked, being put in place; the new build starts next
//   failed       an update the person asked for did not happen: error says why
export function createUpdater({ onChange }) {
  const info = readBuildInfo();
  const platform = platformUpdater();
  const enabled = info !== null && platform !== null;

  let state = { phase: enabled ? 'current' : 'off', latest: null, error: null, bytes: 0, total: 0 };
  let busy = false;
  let timer = null;

  function set(change) {
    state = { ...state, ...change };
    onChange(state);
  }

  let updater = null;
  if (enabled) {
    updater = new platform.Updater({
      provider: 'custom',
      updateProvider: SignedProvider,
      url: info.updateUrl,
      channel: platform.channel,
      key: publicKey(),
    });
    updater.requestHeaders = { 'X-Api-Key': info.updateKey };
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.on('download-progress', (progress) => set({ bytes: progress.transferred, total: progress.total }));
    // electron-updater reports every failure here as well as through the promise it rejects (which install() and
    // check() handle). Only one after quitAndInstall() comes here alone: Squirrel.Mac refusing the new app.
    updater.on('error', (err) => {
      if (state.phase !== 'installing') return;
      console.warn(`reemail: update failed: ${err.stack}`);
      set({ phase: 'failed', error: err.message });
    });
  }

  async function newest() {
    const result = await updater.checkForUpdates();
    if (result === null) throw new Error('the updater is not active in this copy of reemail');
    return result;
  }

  // A check nobody asked for: a failure is logged and the last good state stays.
  async function check() {
    if (busy || !['current', 'available'].includes(state.phase)) return;
    busy = true;
    try {
      const result = await newest();
      set({ phase: result.isUpdateAvailable ? 'available' : 'current', latest: result.updateInfo.version });
    } catch (err) {
      console.warn(`reemail: update check failed: ${err.message} (trying again in ${CHECK_EVERY_MS / 60000} minutes)`);
    } finally {
      busy = false;
    }
  }

  // The one click: always against the newest update info.
  async function install() {
    if (busy || !['current', 'available', 'failed'].includes(state.phase)) return;
    busy = true;
    try {
      set({ phase: 'downloading', error: null, bytes: 0, total: 0 });
      const result = await newest();
      if (!result.isUpdateAvailable) {
        set({ phase: 'current', latest: result.updateInfo.version });
        return;
      }
      set({ latest: result.updateInfo.version });
      await updater.downloadUpdate();
      set({ phase: 'installing' });
      // Silently, and start the new build afterwards.
      updater.quitAndInstall(true, true);
    } catch (err) {
      console.warn(`reemail: update failed: ${err.stack}`);
      set({ phase: 'failed', error: err.message });
    } finally {
      busy = false;
    }
  }

  function start() {
    if (!enabled) return;
    removeOldUpdaterLeftovers().catch((err) => console.warn(`reemail: could not remove what the old updater left: ${err.message}`));
    check();
    timer = setInterval(check, CHECK_EVERY_MS);
    powerMonitor.on('resume', () => setTimeout(check, AFTER_WAKE_MS));
  }

  function stop() {
    if (timer) clearInterval(timer);
  }

  return { start, stop, install, status: () => state };
}
