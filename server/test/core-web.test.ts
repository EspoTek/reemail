// The web app's files: the page asks again on every load, and the files it loads are kept until a deploy changes them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeApp } from './core-helpers.ts';
import { fileVersion, versionedPage } from '../src/http/web.ts';

const KEEP = 'public, max-age=31536000, immutable';

async function setup() {
  const t = await makeApp();
  const web = t.ctx.paths.webDir;
  mkdirSync(join(web, 'vendor'));
  writeFileSync(join(web, 're.js'), 'var RE = 1;');
  writeFileSync(join(web, 'vendor', 'lib.js'), 'var lib = 1;');
  writeFileSync(join(web, 'favicon.svg'), '<svg></svg>');
  writeFileSync(join(web, 'index.html'), '<!doctype html><link rel="icon" href="/favicon.svg" type="image/svg+xml">' +
    '<link rel="stylesheet" href="https://fonts.example.test/a.css"><script src="vendor/lib.js"></script><script src="re.js"></script>' +
    '<script>var row = \'<a href="\' + url + \'">x</a>\';</script>');
  const get = (url: string, headers: Record<string, string> = {}) => t.app.inject({ method: 'GET', url, headers });
  return { t, web, get };
}

test('the page is sent no-cache with an ETag, its local files versioned by their contents and nothing else touched', async () => {
  const { web, get } = await setup();
  const res = await get('/');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['cache-control'], 'no-cache');
  assert.match(String(res.headers['content-type']), /^text\/html/);
  const v = (f: string) => fileVersion(join(web, f));
  assert.equal(res.body, '<!doctype html><link rel="icon" href="/favicon.svg?v=' + v('favicon.svg') + '" type="image/svg+xml">' +
    '<link rel="stylesheet" href="https://fonts.example.test/a.css"><script src="vendor/lib.js?v=' + v('vendor/lib.js') + '"></script>' +
    '<script src="re.js?v=' + v('re.js') + '"></script><script>var row = \'<a href="\' + url + \'">x</a>\';</script>');
  assert.equal((await get('/index.html')).body, res.body);
  assert.equal((await get('/?claim=abc')).body, res.body);
  assert.match(String(res.headers['etag']), /^W\/"[0-9a-f]{24}"$/, 'weak, so Cloudflare keeps it when it compresses the page');
  const again = await get('/', { 'if-none-match': String(res.headers['etag']) });
  assert.equal(again.statusCode, 304, 'nothing changed: a reload costs a 304');
});

test('a file asked for with the version of its contents is kept for a year; without it, or with an old one, it is asked for again', async () => {
  const { web, get } = await setup();
  const first = fileVersion(join(web, 're.js'));
  const kept = await get(`/re.js?v=${first}`);
  assert.equal(kept.statusCode, 200);
  assert.equal(kept.headers['cache-control'], KEEP);
  assert.equal((await get(`/vendor/lib.js?v=${fileVersion(join(web, 'vendor', 'lib.js'))}`)).headers['cache-control'], KEEP);
  assert.equal((await get('/re.js')).headers['cache-control'], 'no-cache');

  // A deploy changes re.js: the page names a new address, and the old one is no longer kept.
  const before = (await get('/')).headers['etag'];
  writeFileSync(join(web, 're.js'), 'var RE = 2;');
  const second = fileVersion(join(web, 're.js'));
  assert.notEqual(second, first);
  const page = await get('/', { 'if-none-match': String(before) });
  assert.equal(page.statusCode, 200, 'the page changed with it');
  assert.ok(page.body.includes(`re.js?v=${second}`));
  assert.equal((await get(`/re.js?v=${first}`)).headers['cache-control'], 'no-cache');
  assert.equal((await get(`/re.js?v=${second}`)).headers['cache-control'], KEEP);
});

test('a page that loads a file that is not there fails loudly instead of going out unversioned', async () => {
  const { web, get } = await setup();
  writeFileSync(join(web, 'index.html'), '<script src="gone.js"></script>');
  const res = await get('/');
  assert.equal(res.statusCode, 500);
  assert.match(res.json().error, /index\.html loads gone\.js, which is not a file in/);
  writeFileSync(join(web, 'index.html'), '<script src="re.js?v=1"></script>');
  assert.match((await get('/')).json().error, /already has a query: leave versioning to the server/);
});

test('the real web app versions cleanly: every file it loads is there', () => {
  const html = versionedPage(fileURLToPath(new URL('../../web', import.meta.url)));
  for (const f of ['re.js', 'vendor/sortablejs/Sortable.min.js', '/favicon.svg']) assert.match(html, new RegExp(`"${f.replace('.', '\\.')}\\?v=[0-9a-f]{12}"`), f);
});
