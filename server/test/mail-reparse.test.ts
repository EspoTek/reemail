// Reading mail the parser cannot handle, and reading stored mail again with a newer parser, end to end against the fake
// IMAP server on 127.0.0.1 (never a real mailbox). Every person and address here is invented.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { randomBytes } from 'node:crypto';
import type { DB } from '../src/db.ts';
import { openMemoryDb } from '../src/db.ts';
import { encryptSecret } from '../src/crypto.ts';
import type { Config } from '../src/config.ts';
import { createMailEngineWith } from '../src/mail/index.ts';
import { PARSER_VERSION } from '../src/mail/parse.ts';
import { reparseLeft } from '../src/mail/reparse.ts';
import { FakeImap, PASSWORD, eml, waitFor } from './mail-fake-imap.ts';

const WRITES = ['SELECT', 'STORE', 'UID STORE', 'COPY', 'UID COPY', 'MOVE', 'UID MOVE', 'EXPUNGE', 'UID EXPUNGE', 'CREATE', 'DELETE', 'RENAME', 'APPEND'];
const KEY = randomBytes(32);
const DAY = 86_400_000;

let imap: FakeImap;
before(async () => {
  imap = new FakeImap();
  await imap.listen();
});
after(async () => imap.close());

function newDb(): DB {
  const db = openMemoryDb();
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'sam@example.com', 'Sam', 'x', 0)").run();
  db.prepare(`INSERT INTO mail_accounts (id, user_id, email, name, position, imap_host, imap_port, imap_tls, imap_username, imap_password_enc,
                smtp_host, smtp_port, smtp_tls, smtp_username, smtp_password_enc, created_at, sync_state)
              VALUES ('a1', 'u1', 'sam@example.com', 'Sam Ortega', 0, '127.0.0.1', ?, 'tls', 'sam', ?, '127.0.0.1', 1, 'tls', 'sam', ?, 0, 'new')`)
    .run(imap.port, encryptSecret(KEY, PASSWORD), encryptSecret(KEY, PASSWORD));
  return db;
}

function engineOn(t: TestContext, db: DB) {
  const log: string[] = [];
  const changed: string[][] = [];
  const config: Config = { dataDir: '/nonexistent', secretKey: KEY, host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1' };
  const engine = createMailEngineWith({ db, config, events: { threadsChanged: (_u, ids) => { changed.push(ids); }, arrival() {}, accountChanged() {} } },
    { tls: { rejectUnauthorized: false }, sentCopyDelayMs: 10_000, imapSilenceMs: 60_000, log: line => { log.push(line); } });
  t.after(() => engine.stop());
  return { engine, log, changed };
}

const syncState = (db: DB) => (db.prepare("SELECT sync_state FROM mail_accounts WHERE id = 'a1'").get() as { sync_state: string }).sync_state;
const msg = (db: DB, messageId: string) => {
  const r = db.prepare('SELECT * FROM messages WHERE message_id = ?').get(messageId) as Record<string, unknown> | undefined;
  if (r === undefined) throw new Error(`no stored message ${messageId}`);
  return r;
};
const fresh = () => {
  for (const name of [...imap.boxes.keys()]) if (!['INBOX', 'Sent', 'Drafts'].includes(name)) imap.boxes.delete(name);
  for (const box of imap.boxes.values()) box.messages.length = 0;
  imap.commands.length = 0;
};

test('a message the parser cannot read is stored as it arrived and the sync carries on', async (t) => {
  fresh();
  const now = Date.now();
  imap.add('INBOX', eml({ id: 'ok-1@example.org', from: 'Robin Vale <robin@example.org>', subject: 'Before', date: new Date(now - 2 * DAY) }));
  const pad = Array.from({ length: 20_000 }, (_, i) => `X-Pad-${i}: ${'a'.repeat(60)}`).join('\r\n');
  imap.add('INBOX', Buffer.from(`From: Robin Vale <robin@example.org>\r\nSubject: Too big\r\nMessage-ID: <bad-1@example.org>\r\n${pad}\r\n\r\nThe body.\r\n`));
  imap.add('INBOX', eml({ id: 'ok-2@example.net', from: 'Jo Park <jo@example.net>', subject: 'After', date: new Date(now - DAY) }));
  const db = newDb();
  const { engine, log } = engineOn(t, db);
  await engine.start();
  await waitFor('the first sync', () => syncState(db) === 'ok');

  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n, 3);
  const bad = msg(db, 'bad-1@example.org');
  assert.equal(bad.subject, 'Too big');
  assert.equal(bad.from_email, 'robin@example.org');
  assert.equal(bad.problem, "reemail couldn't read this email (Max header size for a MIME node exceeded), so it is shown as it arrived.");
  assert.equal(bad.parsed_with, PARSER_VERSION);
  assert.equal(msg(db, 'ok-2@example.net').problem, null);
  assert.ok(log.includes("sam@example.com: couldn't read UID 2 in INBOX (Max header size for a MIME node exceeded); stored as it arrived"), log.join('\n'));
});

const HTML_MAIL = `From: Example Bank <notices@bank.example>
To: sam@example.com
Subject: Your statement is ready
Date: ${new Date(Date.now() - 3600_000).toUTCString()}
Message-ID: <html-1@bank.example>
MIME-Version: 1.0
Content-Type: multipart/alternative; boundary="alt"

--alt
Content-Type: text/plain; charset=utf-8

ExampleBank&#847;&zwnj; &#847;&zwnj; &#847;&zwnj;
--alt
Content-Type: text/html; charset=utf-8

<p>Your statement is in the <a href="https://bank.example/app">app</a>.&#847;&zwnj; &#847;&zwnj;</p>
--alt--
`;

test('stored mail from an older parser is read again in batches; moved mail is found, missing mail keeps its text', async (t) => {
  fresh();
  const now = Date.now();
  for (let i = 0; i < 60; i++) {
    imap.add('INBOX', eml({ id: `fill-${i}@example.org`, from: 'Robin Vale <robin@example.org>', subject: `Note ${i}`, date: new Date(now - (100 + i) * 60_000), body: `Note number ${i}.` }));
  }
  imap.add('INBOX', HTML_MAIL);
  imap.add('INBOX', eml({ id: 'moved-1@example.net', from: 'Jo Park <jo@example.net>', subject: 'Moved', date: new Date(now - 2 * 3600_000), body: 'Still here.' }));
  imap.add('INBOX', eml({ id: 'gone-1@example.net', from: 'Jo Park <jo@example.net>', subject: 'Gone', date: new Date(now - 3 * 3600_000), body: 'Deleted soon.' }));
  imap.add('Sent', eml({ id: 'sent-1@example.com', from: 'Sam Ortega <sam@example.com>', to: 'Jo Park <jo@example.net>', subject: 'Re: Moved', date: new Date(now - DAY), body: 'My reply.' }), { seen: true, date: new Date(now - DAY) });
  imap.addBox('Archive', 44).messages.length = 0;
  imap.add('Archive', eml({ id: 'arch-1@example.org', from: 'Robin Vale <robin@example.org>', subject: 'Archived', date: new Date(now - 5 * DAY), body: 'From the archive.' }));

  // A first engine stores everything with the current parser.
  const db = newDb();
  const first = engineOn(t, db);
  await first.engine.start();
  await waitFor('the first sync', () => syncState(db) === 'ok');
  await first.engine.stop();

  // Make it look like mail stored by the old parser, with a few rows the new one has to deal with.
  db.prepare("UPDATE messages SET body_text = 'old text', snippet = 'old', has_html = 0, attachments_json = '[]', problem = NULL, parsed_with = 0").run();
  db.prepare("UPDATE threads SET snippet = 'old'").run();
  db.prepare("UPDATE messages SET subject = 'As stored' WHERE message_id = 'html-1@bank.example'").run();
  const threadId = msg(db, 'moved-1@example.net').thread_id as string;
  const extra = db.prepare(`INSERT INTO messages (id, account_id, thread_id, folder_path, uidvalidity, uid, message_id, references_json, subject, from_name,
                              from_email, to_json, cc_json, date, body_text, snippet, attachments_json, mine, created_at, parsed_with)
                            VALUES (?, 'a1', ?, ?, ?, ?, ?, '[]', 'x', 'Robin', 'robin@example.org', '[]', '[]', ?, 'old text', 'old', '[]', 0, 0, 0)`);
  // In Archive, from before its UIDVALIDITY changed: found by Message-ID.
  extra.run('row-arch', threadId, 'Archive', 40, 9, 'arch-1@example.org', now - 5 * DAY);
  // In a folder deleted since: keeps its text.
  extra.run('row-old', threadId, 'Old Stuff', 5, 3, 'old-1@example.org', now - 6 * DAY);
  // A reply sent from reemail and not seen in Sent yet: nothing to fetch, left for later.
  extra.run('row-unsent', threadId, '', 0, 0, 'unsent-1@example.com', now - 7 * DAY);
  const movedUid = msg(db, 'moved-1@example.net').uid as number;
  imap.moveAside('INBOX', movedUid, 'INBOX');
  imap.remove('INBOX', msg(db, 'gone-1@example.net').uid as number);
  assert.equal(reparseLeft(db, 'a1'), 66, '63 in INBOX, 1 in Sent, 1 in Archive, 1 in a deleted folder; not the unsent reply');
  imap.commands.length = 0;

  const second = engineOn(t, db);
  await second.engine.start();
  await waitFor('everything read again', () => reparseLeft(db, 'a1') === 0, 15_000);

  const html = msg(db, 'html-1@bank.example');
  assert.equal(html.body_text, 'Your statement is in the \uE000app\uE001https://bank.example/app\uE002.');
  assert.equal(html.snippet, 'Your statement is in the app.');
  assert.equal(html.has_html, 1);
  assert.equal(html.parsed_with, PARSER_VERSION);
  assert.equal(html.subject, 'As stored', 'only the parsed columns change');
  const thread = db.prepare('SELECT snippet FROM threads WHERE id = ?').get(html.thread_id as string) as { snippet: string };
  assert.equal(thread.snippet, 'Your statement is in the app.', 'the thread summary follows');

  assert.equal(msg(db, 'fill-7@example.org').body_text, 'Note number 7.');
  assert.equal(msg(db, 'sent-1@example.com').body_text, 'My reply.');
  const moved = msg(db, 'moved-1@example.net');
  assert.deepEqual([moved.body_text, moved.uid], ['Still here.', movedUid], 'found by Message-ID; its stored location is not this job to change');
  assert.deepEqual([msg(db, 'gone-1@example.net').body_text, msg(db, 'gone-1@example.net').parsed_with], ['old text', PARSER_VERSION]);
  const arch = msg(db, 'arch-1@example.org');
  assert.deepEqual([arch.body_text, arch.uidvalidity, arch.uid], ['From the archive.', 40, 9]);
  assert.deepEqual([msg(db, 'old-1@example.org').body_text, msg(db, 'old-1@example.org').parsed_with], ['old text', PARSER_VERSION]);
  assert.equal(msg(db, 'unsent-1@example.com').parsed_with, 0);

  const progress = second.log.filter(l => /^sam@example\.com: read \d+ stored emails? in \S+ again/.test(l));
  assert.ok(progress.filter(l => l.includes(' in INBOX again')).length >= 2, `INBOX in more than one batch:\n${second.log.join('\n')}`);
  assert.ok(progress.some(l => l.includes('1 no longer there (they keep their text)')), second.log.join('\n'));
  assert.ok(second.log.includes(
    "sam@example.com: reading stored mail again: can't open Old Stuff (The IMAP server 127.0.0.1 reported a problem: no such mailbox), so the 1 email there keeps its text; 0 to go",
  ), second.log.join('\n'));
  assert.ok(second.log.at(-1)!.endsWith('; 0 to go'), second.log.join('\n'));
  assert.ok(second.changed.some(ids => ids.includes(html.thread_id as string)), 'clients hear about the threads read again');

  // Read-only throughout, and the account carries on: new mail after the job still arrives.
  for (const w of WRITES) assert.ok(!imap.commands.includes(w), `sent ${w}`);
  imap.add('INBOX', eml({ id: 'new-1@example.net', from: 'Jo Park <jo@example.net>', subject: 'New', date: new Date() }));
  await waitFor('new mail', () => db.prepare("SELECT 1 FROM messages WHERE message_id = 'new-1@example.net'").get() !== undefined);
  assert.equal(syncState(db), 'ok');
});
