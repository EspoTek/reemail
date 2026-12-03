// Writes a consistent copy of reemail's database to <REEMAIL_DATA_DIR>/backup/<name>.sqlite, for the box's own
// backup (REEMAIL_BACKUP_SCRIPT in the site config) to carry off the box. Runs as the reemail user while the server runs:
// VACUUM INTO reads one consistent snapshot of the live database. The copy is checked before it replaces the last one.
//
//   node backup.mjs nightly         from reemail-backup.timer, every night
//   node backup.mjs before-deploy   from deploy.sh, just before a new version (and its migrations) starts
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

const NAMES = ['nightly', 'before-deploy'];
const name = process.argv[2];
if (!NAMES.includes(name)) throw new Error(`usage: node backup.mjs ${NAMES.join('|')}`);
const dataDir = process.env.REEMAIL_DATA_DIR;
if (!dataDir) throw new Error('REEMAIL_DATA_DIR is not set');

const source = join(dataDir, 'reemail.sqlite');
if (!existsSync(source)) throw new Error(`no database at ${source}`);
const dir = join(dataDir, 'backup');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const target = join(dir, `${name}.sqlite`);
const partial = `${target}.partial`;
rmSync(partial, { force: true });

const started = Date.now();
const db = new DatabaseSync(source);
db.exec('PRAGMA busy_timeout = 10000');
db.prepare('VACUUM INTO ?').run(partial);
db.close();

const copy = new DatabaseSync(partial, { readOnly: true });
const check = copy.prepare('PRAGMA integrity_check').all().map(r => r.integrity_check);
const version = copy.prepare('PRAGMA user_version').get().user_version;
copy.close();
if (check.length !== 1 || check[0] !== 'ok') throw new Error(`the copy failed its integrity check: ${check.join('; ')}`);

renameSync(partial, target);
console.log(`reemail ${name} backup: ${target}, ${(statSync(target).size / 1024 / 1024).toFixed(1)} MB, schema ${version}, ${Date.now() - started} ms`);
