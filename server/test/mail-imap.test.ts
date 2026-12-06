// The account runner end to end, against a small fake IMAP server and a local SMTP server, both on
// 127.0.0.1: first sync, live mail while idling, a wait arriving, filing sent replies in Sent, a dropped
// connection, a wrong password, and a record of every command to prove nothing on the server was changed.
// Every person and address here is invented.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import { openMemoryDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { encryptSecret } from '../src/crypto.ts';
import type { Config } from '../src/config.ts';
import type { MailEngine } from '../src/types.ts';
import { createMailEngineWith } from '../src/mail/index.ts';
import { FakeImap, PASSWORD, eml, waitFor } from './mail-fake-imap.ts';

const KEY = randomBytes(32);
const DAY = 86_400_000;

// ───────────── a local SMTP server ─────────────

const smtpReceived: Buffer[] = [];
let smtp: SMTPServer;
let smtpPort = 0;
/** When true the SMTP server files what it receives in Sent itself, as some providers do. */
let serverFilesSent = false;
let imap: FakeImap;

before(async () => {
  imap = new FakeImap();
  await imap.listen();
  smtp = new SMTPServer({
    logger: false,
    onAuth(auth, _s, cb) { cb(auth.password === PASSWORD ? null : new Error('535 no'), { user: 'sam' }); },
    onData(stream, _s, cb) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        const raw = Buffer.concat(chunks);
        smtpReceived.push(raw);
        if (serverFilesSent) imap.add('Sent', raw, { seen: true });
        cb();
      });
    },
  });
  await new Promise<void>(resolve => smtp.listen(0, '127.0.0.1', () => resolve()));
  smtpPort = (smtp.server.address() as AddressInfo).port;
});

after(async () => {
  await imap.close();
  await new Promise<void>(resolve => smtp.close(() => resolve()));
});

// ───────────── helpers ─────────────

interface Recorded { threads: string[][]; arrivals: [string, string][]; accounts: number; log: string[] }

function setup(imapPassword = PASSWORD): { db: DB; engine: MailEngine; rec: Recorded } {
  const db = openMemoryDb();
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'sam@example.com', 'Sam', 'x', 0)").run();
  db.prepare(`INSERT INTO mail_accounts (id, user_id, email, name, position, imap_host, imap_port, imap_tls, imap_username, imap_password_enc,
                smtp_host, smtp_port, smtp_tls, smtp_username, smtp_password_enc, created_at, sync_state)
              VALUES ('a1', 'u1', 'sam@example.com', 'Sam Ortega', 0, '127.0.0.1', ?, 'tls', 'sam', ?, '127.0.0.1', ?, 'starttls', 'sam', ?, 0, 'new')`)
    .run(imap.port, encryptSecret(KEY, imapPassword), smtpPort, encryptSecret(KEY, PASSWORD));
  const rec: Recorded = { threads: [], arrivals: [], accounts: 0, log: [] };
  const config: Config = { dataDir: '/nonexistent', secretKey: KEY, host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1' };
  const engine = createMailEngineWith({
    db, config,
    events: {
      threadsChanged: (_u, ids) => { rec.threads.push(ids); },
      arrival: (_u, waitId, threadId) => { rec.arrivals.push([waitId, threadId]); },
      accountChanged: () => { rec.accounts++; },
    },
  }, { tls: { rejectUnauthorized: false }, sentCopyDelayMs: 200, imapSilenceMs: 60_000, log: line => { rec.log.push(line); } });
  return { db, engine, rec };
}

const count = (db: DB, sql: string, ...args: (string | number)[]) => (db.prepare(sql).get(...args) as { n: number }).n;
const account = (db: DB) => ({ ...db.prepare('SELECT sync_state, sync_error, last_sync_at, sent_path FROM mail_accounts WHERE id = ?').get('a1') });
const threadOf = (db: DB, messageId: string) => (db.prepare('SELECT thread_id FROM messages WHERE message_id = ?').get(messageId) as { thread_id: string } | undefined)?.thread_id;

const WRITES = ['SELECT', 'STORE', 'UID STORE', 'COPY', 'UID COPY', 'MOVE', 'UID MOVE', 'EXPUNGE', 'UID EXPUNGE', 'CREATE', 'DELETE', 'RENAME', 'SUBSCRIBE', 'UNSUBSCRIBE', 'CLOSE'];

// ───────────── the tests ─────────────

test('first sync, live mail, a wait arriving, replies filed in Sent, reconnecting, and nothing changed on the server', async () => {
  const now = Date.now();
  imap.add('INBOX', eml({ id: 'm1@example.org', from: 'Robin Vale <robin@example.org>', subject: 'Shelf order', date: new Date(now - 3 * DAY) }), { seen: true });
  imap.add('INBOX', eml({ id: 'm2@example.net', from: 'Jo Park <jo@example.net>', subject: 'Lunch?', date: new Date(now - 2 * DAY) }));
  imap.add('INBOX', eml({ id: 'm3@example.org', from: 'Robin Vale <robin@example.org>', subject: 'Re: Quote', date: new Date(now - DAY), inReplyTo: 's2@example.com' }));
  imap.add('Sent', eml({ id: 's1@example.com', from: 'Sam Ortega <sam@example.com>', to: 'old@example.org', subject: 'Ancient', date: new Date(now - 120 * DAY) }), { seen: true, date: new Date(now - 120 * DAY) });
  imap.add('Sent', eml({ id: 's2@example.com', from: 'Sam Ortega <sam@example.com>', to: 'Robin Vale <robin@example.org>', subject: 'Quote', date: new Date(now - 1.5 * DAY) }), { seen: true, date: new Date(now - 1.5 * DAY) });
  imap.add('Drafts', eml({ id: 'd1@example.com', from: 'Sam Ortega <sam@example.com>', subject: 'Draft', date: new Date(now) }));

  const { db, engine, rec } = setup();
  await engine.start();
  await waitFor('the first sync', () => account(db).sync_state === 'ok');

  // INBOX in full, Sent from the last 90 days only, nothing from other folders.
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM messages'), 4);
  assert.equal(threadOf(db, 's1@example.com'), undefined);
  assert.equal(threadOf(db, 'd1@example.com'), undefined);
  assert.equal(threadOf(db, 's2@example.com'), threadOf(db, 'm3@example.org'));
  const unread = (id: string) => (db.prepare('SELECT unread FROM threads WHERE id = ?').get(threadOf(db, id)!) as { unread: number }).unread;
  assert.equal(unread('m1@example.org'), 0);
  assert.equal(unread('m2@example.net'), 1);
  assert.equal(account(db).sent_path, 'Sent');
  assert.ok(typeof account(db).last_sync_at === 'number');
  const fs = db.prepare('SELECT path, role, uidvalidity, last_uid FROM folder_sync ORDER BY path').all().map(r => ({ ...r }));
  assert.deepEqual(fs, [{ path: 'INBOX', role: 'inbox', uidvalidity: 11, last_uid: 3 }, { path: 'Sent', role: 'sent', uidvalidity: 22, last_uid: 2 }]);
  assert.ok(rec.log.includes('sam@example.com: INBOX 3/3'), rec.log.join('\n'));
  assert.ok(rec.accounts >= 2, 'syncing, then ok');

  // Live: once the connection idles on INBOX, a new message arrives from someone being waited on.
  await waitFor('IDLE', () => imap.commands.includes('IDLE'));
  db.prepare("INSERT INTO waits (id, user_id, account_id, who, email, note, created_at, acked) VALUES ('w1', 'u1', 'a1', 'kim', NULL, 'the contract', 0, 1)").run();
  imap.add('INBOX', eml({ id: 'm4@example.biz', from: 'Kim Lee <kim@example.biz>', subject: 'Contract', date: new Date() }), { seen: true });
  await waitFor('live mail', () => threadOf(db, 'm4@example.biz') !== undefined);
  assert.equal(unread('m4@example.biz'), 1, 'live mail is unread whatever the server flag says');
  await waitFor('the arrival', () => rec.arrivals.length === 1);
  assert.deepEqual(rec.arrivals, [['w1', threadOf(db, 'm4@example.biz')]]);

  // A reply: the server does not file it, so reemail appends the exact message to Sent, then sees it there.
  const view = await engine.sendReply('u1', threadOf(db, 'm4@example.biz')!, { text: 'Signed and attached.', to: [{ name: 'Kim Lee', email: 'kim@example.biz' }], cc: [], attachments: [], timeZone: 'Europe/Paris' });
  const sentId = (db.prepare('SELECT message_id FROM messages WHERE id = ?').get(view.id) as { message_id: string }).message_id;
  await waitFor('the reply in Sent', () => (db.prepare('SELECT uid FROM messages WHERE id = ?').get(view.id) as { uid: number }).uid > 0);
  assert.equal(imap.appended.length, 1);
  assert.ok(imap.appended[0]!.equals(smtpReceived[smtpReceived.length - 1]!), 'the appended copy is byte for byte what was sent');
  assert.ok(imap.boxes.get('Sent')!.messages.at(-1)!.flags.has('\\Seen'));
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM messages WHERE message_id = ?', sentId), 1);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM sent_copies'), 0);
  assert.deepEqual({ ...db.prepare('SELECT folder_path FROM messages WHERE id = ?').get(view.id) }, { folder_path: 'Sent' });

  // A reply the server files by itself is found there and not appended a second time.
  serverFilesSent = true;
  const view2 = await engine.sendReply('u1', threadOf(db, 'm2@example.net')!, { text: 'Yes, 1pm.', to: [{ name: 'Jo Park', email: 'jo@example.net' }], cc: [], attachments: [], timeZone: 'Europe/Paris' });
  await waitFor('the second reply seen in Sent', () => (db.prepare('SELECT uid FROM messages WHERE id = ?').get(view2.id) as { uid: number }).uid > 0);
  assert.equal(imap.appended.length, 1);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM sent_copies'), 0);
  serverFilesSent = false;

  // The connection drops: it reconnects quietly and keeps up.
  const errorsBefore = rec.log.filter(l => l.includes('did not') || l.includes('error')).length;
  imap.dropAll();
  await new Promise(r => setTimeout(r, 100));
  imap.add('INBOX', eml({ id: 'm5@example.net', from: 'Jo Park <jo@example.net>', subject: 'Re: Lunch?', inReplyTo: 'm2@example.net', date: new Date() }));
  await waitFor('mail after reconnecting', () => threadOf(db, 'm5@example.net') !== undefined);
  assert.equal(threadOf(db, 'm5@example.net'), threadOf(db, 'm2@example.net'));
  assert.equal(account(db).sync_state, 'ok');
  assert.equal(rec.log.filter(l => l.includes('did not') || l.includes('error')).length, errorsBefore);

  await engine.stop();

  // Read-only: every mailbox was EXAMINEd, nothing was flagged, moved, copied or deleted; one APPEND for one reply.
  for (const w of WRITES) assert.ok(!imap.commands.includes(w), `sent ${w}`);
  assert.equal(imap.commands.filter(c => c === 'APPEND').length, 1);
  assert.ok(imap.commands.includes('EXAMINE'));
  assert.ok(rec.threads.length > 0);
});

test('a wrong password shows on the account as a readable error and keeps retrying', async () => {
  const { db, engine } = setup('wrong-password');
  await engine.start();
  await waitFor('the error state', () => account(db).sync_state === 'error');
  assert.match(String(account(db).sync_error), /did not accept the username or password/);
  await engine.stop();
});
