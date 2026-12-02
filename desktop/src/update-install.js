// Puts a downloaded, verified update in place and starts it (updater.js has checked its hash against the signed
// manifest before anything here runs).
//
//   macOS    the zip's reemail.app replaces this one. Before the swap, the new app must pass codesign's strict check
//            and be signed by the same Developer ID team as this one. The old copy waits in .reemail-update beside
//            the app until the new build starts and removes it.
//   Windows  the NSIS installer runs silently over this install (per user, so no administrator prompt), closes this
//            copy and starts the new one (--force-run).
//   Linux    the AppImage replaces this one's file.
import { app } from 'electron';
import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, chmod, copyFile, mkdir, rename, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
// Electron's own fs reads .asar files as folders, so removing an app bundle with it stops at its app.asar. The
// original fs sees them as the plain files they are.
import originalFs from 'original-fs';

const rm = originalFs.promises.rm;

const run = promisify(execFile);

// /Applications/reemail.app from /Applications/reemail.app/Contents/MacOS/reemail.
function macApp() {
  const path = dirname(dirname(dirname(process.execPath)));
  if (!path.endsWith('.app')) throw new Error(`this copy of reemail is not inside an app bundle: ${process.execPath}`);
  return path;
}

const macStage = () => join(dirname(macApp()), '.reemail-update');

async function writable(dir, what) {
  try {
    await access(dir, constants.W_OK);
  } catch (err) {
    if (err.code === 'EACCES' || err.code === 'EPERM' || err.code === 'EROFS') {
      throw new Error(`reemail cannot replace ${what} in ${dir}: it may not write there. Install the new version by hand.`);
    }
    throw err;
  }
}

// Throws, before anything is downloaded, when this copy cannot be replaced.
export async function checkReplaceable() {
  if (process.platform === 'darwin') {
    const path = macApp();
    // macOS runs an app opened straight from a download from a read-only copy elsewhere (App Translocation).
    if (path.includes('/AppTranslocation/')) {
      throw new Error('macOS is running reemail from a temporary copy. Move reemail to Applications, open it from there, then update.');
    }
    await writable(dirname(path), 'reemail.app');
  } else if (process.platform === 'linux') {
    await writable(dirname(process.env.APPIMAGE), basename(process.env.APPIMAGE));
  }
}

async function teamOf(path) {
  // codesign prints the signature's details on stderr.
  const { stderr } = await run('codesign', ['-dv', '--verbose=2', path]);
  const team = /^TeamIdentifier=(.+)$/m.exec(stderr)?.[1];
  if (!team || team === 'not set') throw new Error(`${path} is not signed with a Developer ID`);
  return team;
}

async function installMac(zip) {
  const current = macApp();
  const stage = macStage();
  await rm(stage, { recursive: true, force: true });
  await mkdir(stage);
  await run('ditto', ['-x', '-k', zip, join(stage, 'new')]);
  const next = join(stage, 'new', basename(current));
  await stat(next);
  await run('codesign', ['--verify', '--deep', '--strict', next]);
  const [want, got] = await Promise.all([teamOf(current), teamOf(next)]);
  if (got !== want) throw new Error(`the update is signed by team ${got}, not ${want}`);

  const old = join(stage, 'old.app');
  await rename(current, old);
  try {
    await rename(next, current);
  } catch (err) {
    // Put this copy back, so a failed swap leaves the app as it was.
    await rename(old, current);
    throw err;
  }
  app.relaunch();
  app.exit(0);
}

async function installWindows(setup) {
  const child = spawn(setup, ['/S', '--updated', '--force-run'], { detached: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
  app.quit();
}

async function installAppImage(download) {
  const target = process.env.APPIMAGE;
  const next = `${target}.update-${process.pid}`;
  await copyFile(download, next);
  await chmod(next, 0o755);
  await rename(next, target);
  app.relaunch({ execPath: target, args: process.argv.slice(1) });
  app.exit(0);
}

export async function installUpdate(path) {
  if (process.platform === 'darwin') return installMac(path);
  if (process.platform === 'win32') return installWindows(path);
  if (process.platform === 'linux') return installAppImage(path);
  throw new Error(`reemail cannot update itself on ${process.platform}`);
}

// At every start: the copy an update replaced, and any download a stopped update left in the temp folder.
export async function removeLeftovers() {
  await rm(join(app.getPath('temp'), 'reemail-update'), { recursive: true, force: true });
  if (process.platform === 'darwin') await rm(macStage(), { recursive: true, force: true });
}
