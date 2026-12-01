// The app's settings, one JSON file in its user data folder:
//   { "server": "https://mail.example.com", "window": { "x", "y", "width", "height", "maximized" } }
// Both keys are absent until first set: "server" until the first-run page connects, "window"
// until the window first closes.
import { app } from 'electron';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

const file = () => join(app.getPath('userData'), 'settings.json');

export function readSettings() {
  let text;
  try {
    text = readFileSync(file(), 'utf8');
  } catch (err) {
    // No file yet is the first run.
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  const settings = JSON.parse(text);
  if ('server' in settings && typeof settings.server !== 'string') {
    throw new Error(`${file()}: "server" must be a string`);
  }
  return settings;
}

export function writeSettings(settings) {
  const tmp = `${file()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(tmp, file());
}
