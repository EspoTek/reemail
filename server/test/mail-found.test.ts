// Searching older mail on the mail server (Sent, Archive, All Mail), opening an email found there, and keeping one to
// reply to it: end to end through the HTTP routes against the fake IMAP server on 127.0.0.1, never a real mailbox.
// Every person and address here is invented.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { DB } from '../src/db.ts';
import { encryptSecret } from '../src/crypto.ts';
import type { Config } from '../src/config.ts';
import type { FoundSearch, FoundMessage, ThreadView } from '../src/types.ts';
import { createMailEngineWith } from '../src/mail/index.ts';
import { foundRef } from '../src/mail/source.ts';
import { FakeImap, PASSWORD, eml, waitFor } from './mail-fake-imap.ts';
import { call, makeApp, owner } from './core-helpers.ts';

const WRITES = ['SELECT', 'STORE', 'UID STORE', 'COPY', 'UID COPY', 'MOVE', 'UID MOVE', 'EXPUNGE', 'UID EXPUNGE', 'CREATE', 'DELETE', 'RENAME', 'APPEND'];
const DAY = 86_400_000;

let imap: FakeImap;
before(async () => {
  imap = new FakeImap();
  imap.addBox('Archive', 44, '\\HasNoChildren \\Archive');
  imap.addBox('All Mail', 55, '\\HasNoChildren \\All');
  await imap.listen();
});
after(async () => imap.close());

async function world(t: TestContext) {
  const app = await makeApp();
  t.after(() => app.app.close());
  const { cookie, userId } = await owner(app);
  const key = app.ctx.config.secretKey;
  app.db.prepare(`INSERT INTO mail_accounts (id, user_id, email, name, position, imap_host, imap_port, imap_tls, imap_username, imap_password_enc,
                    smtp_host, smtp_port, smtp_tls, smtp_username, smtp_password_enc, created_at, sync_state)
                  VALUES ('a1', ?, 'sam@example.com', 'Sam Ortega', 0, '127.0.0.1', ?, 'tls', 'sam', ?, '127.0.0.1', 1, 'tls', 'sam', ?, 0, 'new')`)
    .run(userId, imap.port, encryptSecret(key, PASSWORD), encryptSecret(key, PASSWORD));
  const config: Config = { dataDir: '/nonexistent', secretKey: key, host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1' };
  const changed: string[][] = [];
  const engine = createMailEngineWith({ db: app.db, config, events: { threadsChanged(_u, ids) { changed.push(ids); }, arrival() {}, accountChanged() {} } },
    { tls: { rejectUnauthorized: false }, sentCopyDelayMs: 10_000, imapSilenceMs: 60_000, log: () => {} });
  t.after(() => engine.stop());
  app.ctx.engine = engine;
  return { app, cookie, userId, engine, changed };
}

const syncState = (db: DB) => (db.prepare("SELECT sync_state FROM mail_accounts WHERE id = 'a1'").get() as { sync_state: string }).sync_state;

test('older mail on the server: Sent past 90 days, Archive and All Mail, every word, mail reemail holds left out, opened and kept read-only', async (t) => {
  const now = Date.now();
  // In INBOX: read by reemail, so never one of the server's results, though it is in All Mail too.
  const inbox = eml({ id: 'in-1@example.org', from: 'Robin Vale <robin@example.org>', subject: 'Oak shelves', date: new Date(now - DAY), body: 'The shelves ship Friday.' });
  imap.add('INBOX', inbox);
  imap.add('All Mail', inbox);
  // Sent 200 days ago, before the 90 days reemail reads of Sent: Kim is only in To. A copy is in All Mail as well.
  const toKim = eml({ id: 'sent-old@example.com', from: 'Sam Ortega <sam@example.com>', to: 'Kim Lee <kim@lee.example>', subject: 'Quote for the deck', date: new Date(now - 200 * DAY), body: 'Here is the oak quote.' });
  imap.add('Sent', toKim, { date: new Date(now - 200 * DAY) });
  imap.add('All Mail', toKim, { date: new Date(now - 200 * DAY) });
  // Archived years ago in another mail client.
  imap.add('Archive', eml({ id: 'arch-1@example.net', from: 'Jo Park <jo@park.example>', subject: 'Invoice 42', date: new Date(now - 400 * DAY), body: 'Oak table, paid in full.' }), { date: new Date(now - 400 * DAY) });
  imap.add('Archive', eml({ id: 'arch-2@example.net', from: 'Jo Park <jo@park.example>', subject: 'Lunch', date: new Date(now - 300 * DAY), body: 'Thursday?' }), { date: new Date(now - 300 * DAY) });

  const { app, cookie, engine, changed } = await world(t);
  await engine.start();
  await waitFor('the first sync', () => syncState(app.db) === 'ok');
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE message_id = 'sent-old@example.com'").get()!['n'], 0, 'older than reemail reads of Sent');
  imap.commands.length = 0;

  const search = async (q: string) => {
    const res = await call(app, cookie, 'GET', `/api/search/server?${new URLSearchParams({ q })}`);
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as FoundSearch;
  };
  const oak = await search('oak');
  assert.deepEqual(oak.notConnected, []);
  assert.deepEqual(oak.found.map(f => [f.subject, f.where, f.from.email]), [
    // Newest first. The email you sent shows who it went to, and its copy in All Mail is the same email, shown once.
    ['Quote for the deck', 'sent', 'kim@lee.example'],
    ['Invoice 42', 'archive', 'jo@park.example'],
  ], 'the INBOX email matches too, but reemail holds it');
  assert.deepEqual((await search('kim')).found.map(f => f.subject), ['Quote for the deck'], 'a name in To');
  assert.deepEqual((await search('OAK paid')).found.map(f => f.subject), ['Invoice 42'], 'every word, ignoring case');
  assert.deepEqual((await search('invoice lunch')).found, [], 'words in different emails are no match');
  assert.deepEqual((await search('nothing-like-this')).found, []);
  assert.equal((await call(app, cookie, 'GET', '/api/search/server?q=a')).statusCode, 400);
  assert.equal((await call(app, cookie, 'GET', '/api/search/server?q=oak&accountId=not-mine')).statusCode, 404);

  // Opened from the server, not stored; its ref is its messages' id for the original (and attachments, as sent).
  const invoice = oak.found[1]!;
  const opened = (await call(app, cookie, 'GET', `/api/found/${invoice.ref}`)).json() as FoundMessage;
  assert.deepEqual([opened.subject, opened.where, opened.message.id, opened.message.from.email, opened.message.mine, opened.message.body],
    ['Invoice 42', 'archive', invoice.ref, 'jo@park.example', false, 'Oak table, paid in full.']);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE message_id = 'arch-1@example.net'").get()!['n'], 0);
  const original = await call(app, cookie, 'GET', `/api/messages/${invoice.ref}/original`);
  assert.equal(original.statusCode, 200);
  assert.match(original.body, /Message-ID: &lt;arch-1@example.net&gt;/);
  const sentOne = (await call(app, cookie, 'GET', `/api/found/${oak.found[0]!.ref}`)).json() as FoundMessage;
  assert.equal(sentOne.message.mine, true, 'found in Sent: yours');

  // Kept to reply to it: a thread of its own, filed as Done, its email where it is on the server.
  const kept = await call(app, cookie, 'POST', `/api/found/${invoice.ref}/keep`);
  assert.equal(kept.statusCode, 200, kept.body);
  const thread = kept.json() as ThreadView;
  assert.deepEqual([thread.status, thread.subject, thread.unread, thread.messages.length, thread.messages[0]!.mine], ['done', 'Invoice 42', false, 1, false]);
  assert.deepEqual({ ...app.db.prepare("SELECT folder_path, uid FROM messages WHERE message_id = 'arch-1@example.net'").get() }, { folder_path: 'Archive', uid: 1 });
  assert.ok(changed.some(ids => ids.includes(thread.id)), 'the app is told about the thread');
  // Kept twice (two clicks): the same thread. And now reemail holds it, so it is no longer one of the server's results.
  assert.equal(((await call(app, cookie, 'POST', `/api/found/${invoice.ref}/keep`)).json() as ThreadView).id, thread.id);
  assert.deepEqual((await search('oak')).found.map(f => f.subject), ['Quote for the deck']);
  // Its stored email reads from the same place.
  const storedId = thread.messages[0]!.id;
  assert.equal((await call(app, cookie, 'GET', `/api/messages/${storedId}/original`)).statusCode, 200);

  assert.deepEqual(imap.commands.filter(c => WRITES.includes(c)), [], 'nothing written to the mail server');
});

test('older mail on the server: refs that are not yours or not refs, and an account that is not connected', async (t) => {
  const { app, cookie } = await world(t);
  // Not started: not connected.
  const res = await call(app, cookie, 'GET', '/api/search/server?q=oak');
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), { found: [], notConnected: ['sam@example.com'] });

  const someone = foundRef({ accountId: 'someone-else', folderPath: 'Archive', uidvalidity: 44, uid: 1, messageId: 'x@example.net', where: 'archive', date: 0 });
  for (const ref of [someone, 'found.bm90IGpzb24', 'found.WyJhMSJd']) {
    for (const [method, url] of [['GET', `/api/found/${ref}`], ['POST', `/api/found/${ref}/keep`], ['GET', `/api/messages/${ref}/original`]] as const) {
      const r = await call(app, cookie, method, url);
      assert.equal(r.statusCode, 404, `${method} ${url}: ${r.body}`);
      assert.equal(r.json().error, 'That email was not found.');
    }
  }
  const mine = foundRef({ accountId: 'a1', folderPath: 'Archive', uidvalidity: 44, uid: 1, messageId: 'arch-1@example.net', where: 'archive', date: 0 });
  const offline = await call(app, cookie, 'GET', `/api/found/${mine}`);
  assert.equal(offline.statusCode, 503);
  assert.equal(offline.json().error, "sam@example.com isn't connected right now, so this email can't be fetched from the mail server.");
});
