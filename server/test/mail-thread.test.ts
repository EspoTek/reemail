// Threading, thread summaries, triage state on arrival, and "waiting on" arrivals. Invented people only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { loadAccount } from '../src/mail/connect.ts';
import type { AccountRow } from '../src/mail/connect.ts';
import { ingestMessages } from '../src/mail/ingest.ts';
import type { FetchedMessage, IngestMode } from '../src/mail/ingest.ts';
import type { ParsedMessage } from '../src/mail/parse.ts';

const DAY = 86_400_000;
const T0 = Date.parse('2025-11-01T00:00:00Z');
const ME = { name: 'Sam Ortega', email: 'sam@example.com' };
const ROBIN = { name: 'Robin Vale', email: 'robin@example.org' };
const JO = { name: 'Jo Park', email: 'jo@example.net' };

function setup(): { db: DB; account: AccountRow } {
  const db = openMemoryDb();
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'sam@example.com', 'Sam', 'x', 0)").run();
  db.prepare(`INSERT INTO mail_accounts (id, user_id, email, name, position, imap_host, imap_port, imap_tls, imap_username, imap_password_enc,
                smtp_host, smtp_port, smtp_tls, smtp_username, smtp_password_enc, created_at, sync_state)
              VALUES ('a1', 'u1', 'Sam@Example.com', 'Sam Ortega', 0, 'imap.invalid', 993, 'tls', 'sam', 'x', 'smtp.invalid', 465, 'tls', 'sam', 'x', 0, 'new')`).run();
  return { db, account: loadAccount(db, 'a1') };
}

let uid = 0;
const roleOf = (folder: string) => folder === 'INBOX' ? 'inbox' as const : folder === 'Sent' ? 'sent' as const : folder === 'Junk' ? 'junk' as const : 'folder' as const;
function msg(p: Partial<ParsedMessage> & { messageId: string; from: ParsedMessage['from']; date: number }, opts: { seen?: boolean; folder?: string } = {}): FetchedMessage {
  const parsed: ParsedMessage = {
    inReplyTo: null, references: [], subject: 'Shelf order', replyTo: null, to: [ME], cc: [], bodyText: 'text of ' + p.messageId,
    snippet: 'snippet of ' + p.messageId, attachments: [], problem: null, hasHtml: false, ...p,
  };
  return { parsed, folderPath: opts.folder ?? 'INBOX', role: roleOf(opts.folder ?? 'INBOX'), uidvalidity: 7, uid: ++uid, seen: opts.seen ?? false, receivedAt: p.date };
}

function ingest(db: DB, account: AccountRow, m: FetchedMessage[], mode: IngestMode = 'live') {
  return ingestMessages(db, account, m, mode, T0 + 100 * DAY);
}

const threadOf = (db: DB, messageId: string) =>
  (db.prepare('SELECT thread_id FROM messages WHERE message_id = ?').get(messageId) as { thread_id: string }).thread_id;
const thread = (db: DB, id: string) => db.prepare('SELECT * FROM threads WHERE id = ?').get(id) as Record<string, unknown>;

test('replies join by In-Reply-To and References; unrelated mail starts its own thread', () => {
  const { db, account } = setup();
  ingest(db, account, [msg({ messageId: 'a@x', from: ROBIN, date: T0 })]);
  ingest(db, account, [msg({ messageId: 'b@x', from: ROBIN, date: T0 + 1000, inReplyTo: 'a@x', subject: 'Re: Shelf order' })]);
  ingest(db, account, [msg({ messageId: 'c@x', from: JO, date: T0 + 2000, references: ['zzz@x', 'b@x'], subject: 'Different subject' })]);
  ingest(db, account, [msg({ messageId: 'd@x', from: JO, date: T0 + 3000, subject: 'Shelf order' })]);
  assert.equal(threadOf(db, 'b@x'), threadOf(db, 'a@x'));
  assert.equal(threadOf(db, 'c@x'), threadOf(db, 'a@x'));
  assert.notEqual(threadOf(db, 'd@x'), threadOf(db, 'a@x'));
});

test('a message stored before its parent: the parent joins the reply\'s thread', () => {
  const { db, account } = setup();
  // Your reply in Sent is read after their answer in INBOX.
  ingest(db, account, [msg({ messageId: 'answer@x', from: ROBIN, date: T0 + 2000, inReplyTo: 'mine@x', subject: 'Re: Quote' })], 'initial');
  ingest(db, account, [msg({ messageId: 'mine@x', from: ME, to: [ROBIN], date: T0 + 1000, subject: 'Quote' }, { folder: 'Sent' })], 'initial');
  assert.equal(threadOf(db, 'mine@x'), threadOf(db, 'answer@x'));
});

test('subject fallback: reply prefix, same subject, within 30 days, shared participant', () => {
  const { db, account } = setup();
  ingest(db, account, [msg({ messageId: 's1@x', from: ROBIN, date: T0, subject: 'Shelf order' })]);
  ingest(db, account, [msg({ messageId: 's2@x', from: ROBIN, date: T0 + 5 * DAY, subject: 'RE:  shelf  ORDER' })]);
  // No reply prefix: a new thread even with the same subject.
  ingest(db, account, [msg({ messageId: 's3@x', from: ROBIN, date: T0 + 6 * DAY, subject: 'Shelf order' })]);
  // Same subject but nobody in common except you.
  ingest(db, account, [msg({ messageId: 's4@x', from: JO, date: T0 + 7 * DAY, subject: 'Re: Shelf order' })]);
  // Too old: the latest message of the candidate thread is more than 30 days earlier.
  ingest(db, account, [msg({ messageId: 's5@x', from: { name: 'Kim', email: 'kim@example.biz' }, date: T0 - 40 * DAY, subject: 'Lunch' })]);
  ingest(db, account, [msg({ messageId: 's6@x', from: { name: 'Kim', email: 'kim@example.biz' }, date: T0 + 10 * DAY, subject: 'Re: Lunch' })]);
  assert.equal(threadOf(db, 's2@x'), threadOf(db, 's1@x'));
  assert.notEqual(threadOf(db, 's3@x'), threadOf(db, 's2@x'));
  assert.notEqual(threadOf(db, 's4@x'), threadOf(db, 's3@x'));
  assert.notEqual(threadOf(db, 's4@x'), threadOf(db, 's1@x'));
  assert.notEqual(threadOf(db, 's6@x'), threadOf(db, 's5@x'));
});

test('summary: latest date either way, sender and snippet from the latest message that is not yours', () => {
  const { db, account } = setup();
  ingest(db, account, [msg({ messageId: 'q1@x', from: ROBIN, date: T0, subject: 'Quote', snippet: 'can you quote' })]);
  const id = threadOf(db, 'q1@x');
  // Your reply, found in Sent, moves the date but not the sender or snippet.
  ingest(db, account, [msg({ messageId: 'q2@x', from: ME, to: [ROBIN], date: T0 + 1000, inReplyTo: 'q1@x', subject: 'Re: Quote', snippet: 'here it is' }, { folder: 'Sent' })]);
  let t = thread(db, id);
  assert.equal(t.date, T0 + 1000);
  assert.equal(t.from_email, ROBIN.email);
  assert.equal(t.snippet, 'can you quote');
  assert.equal((db.prepare("SELECT mine FROM messages WHERE message_id = 'q2@x'").get() as { mine: number }).mine, 1);
  ingest(db, account, [msg({ messageId: 'q3@x', from: JO, date: T0 + 2000, inReplyTo: 'q2@x', subject: 'Re: Quote', snippet: 'looks good' })]);
  t = thread(db, id);
  assert.equal(t.from_name, 'Jo Park');
  assert.equal(t.snippet, 'looks good');
  assert.equal(t.subject, 'Re: Quote');
});

test('mail in Sent is yours even when sent from another of your addresses', () => {
  const { db, account } = setup();
  ingest(db, account, [msg({ messageId: 'p1@x', from: ROBIN, date: T0 })]);
  const id = threadOf(db, 'p1@x');
  db.prepare("UPDATE threads SET status = 'done', unread = 0 WHERE id = ?").run(id);
  db.prepare("INSERT INTO waits (id, user_id, account_id, who, email, note, created_at, acked) VALUES ('w', 'u1', 'a1', 'sam', NULL, '', 0, 1)").run();
  const r = ingest(db, account, [msg({ messageId: 'p2@x', from: { name: 'Sam', email: 'sam@alias.example' }, to: [ROBIN], date: T0 + 1, inReplyTo: 'p1@x' }, { folder: 'Sent' })]);
  assert.deepEqual(r.arrivals, []);
  assert.equal((db.prepare("SELECT mine FROM messages WHERE message_id = 'p2@x'").get() as { mine: number }).mine, 1);
  assert.deepEqual([thread(db, id).status, thread(db, id).unread], ['done', 0]);
});

test('mail you sent only to others starts a thread filed as Done, not unread, showing who you wrote to', () => {
  const { db, account } = setup();
  ingest(db, account, [msg({ messageId: 'o1@x', from: ME, to: [JO], date: T0, subject: 'Hello' }, { folder: 'Sent' })]);
  const id = threadOf(db, 'o1@x');
  const t = thread(db, id);
  assert.deepEqual([t.unread, t.status, t.from_email], [0, 'done', JO.email]);
  // A second email of yours in it changes nothing; their reply is new mail.
  ingest(db, account, [msg({ messageId: 'o2@x', from: ME, to: [JO], date: T0 + 1, subject: 'Re: Hello', inReplyTo: 'o1@x' }, { folder: 'Sent' })]);
  assert.deepEqual([thread(db, id).status, thread(db, id).unread], ['done', 0]);
  ingest(db, account, [msg({ messageId: 'o3@x', from: JO, date: T0 + 2, subject: 'Re: Hello', inReplyTo: 'o2@x' })]);
  assert.deepEqual([thread(db, id).status, thread(db, id).unread], ['inbox', 1]);
});

test('mail you sent to yourself, found only in Sent, is mail to sort and is not unread', () => {
  const { db, account } = setup();
  // To or Cc, compared ignoring case (the account is Sam@Example.com).
  ingest(db, account, [msg({ messageId: 's1@x', from: ME, to: [ME], date: T0, subject: 'Note' }, { folder: 'Sent' })]);
  ingest(db, account, [msg({ messageId: 's2@x', from: ME, to: [JO], cc: [{ name: '', email: 'SAM@example.com' }], date: T0, subject: 'Plan' }, { folder: 'Sent' })]);
  for (const m of ['s1@x', 's2@x']) assert.deepEqual([thread(db, threadOf(db, m)).status, thread(db, threadOf(db, m)).unread], ['inbox', 0]);

  // Into a finished thread, it brings the thread back, still not unread.
  const id = threadOf(db, 's2@x');
  db.prepare("UPDATE threads SET status = 'done' WHERE id = ?").run(id);
  ingest(db, account, [msg({ messageId: 's3@x', from: ME, to: [ME], date: T0 + 1, subject: 'Re: Plan', inReplyTo: 's2@x' }, { folder: 'Sent' })]);
  assert.deepEqual([thread(db, id).status, thread(db, id).unread], ['inbox', 0]);
});

test('mail in INBOX from your own address is mail you received: a note to yourself, a shop\'s order notification', () => {
  const { db, account } = setup();
  ingest(db, account, [msg({ messageId: 'note@x', from: ME, to: [ME], date: T0, subject: 'Submit the tax form' })]);
  ingest(db, account, [msg({ messageId: 'order@x', from: ME, to: [ME], replyTo: [ROBIN], date: T0 + 1, subject: 'New order #12' })]);
  for (const id of ['note@x', 'order@x']) {
    assert.equal((db.prepare('SELECT mine FROM messages WHERE message_id = ?').get(id) as { mine: number }).mine, 0);
    const t = thread(db, threadOf(db, id));
    assert.deepEqual([t.unread, t.status, t.from_email], [1, 'inbox', ME.email]);
  }
});

test('mail you sent yourself, read from Sent before INBOX, shows once it is delivered', () => {
  const { db, account } = setup();
  db.prepare("INSERT INTO waits (id, user_id, account_id, who, email, note, created_at, acked) VALUES ('w', 'u1', 'a1', 'Sam', ?, '', 0, 1)").run(ME.email);
  ingest(db, account, [msg({ messageId: 'self@x', from: ME, to: [ME], date: T0, subject: 'Reminder' }, { folder: 'Sent' })]);
  const id = threadOf(db, 'self@x');
  assert.equal(thread(db, id).unread, 0);
  db.prepare("UPDATE threads SET status = 'done' WHERE id = ?").run(id);

  const r = ingest(db, account, [msg({ messageId: 'self@x', from: ME, to: [ME], date: T0, subject: 'Reminder' })]);
  assert.equal(r.stored, 0);
  assert.deepEqual(r.threadIds, [id]);
  assert.deepEqual(r.arrivals, [{ waitId: 'w', threadId: id }]);
  const row = { ...db.prepare("SELECT folder_path, mine FROM messages WHERE message_id = 'self@x'").get() };
  assert.deepEqual(row, { folder_path: 'INBOX', mine: 0 });
  const t = thread(db, id);
  assert.deepEqual([t.unread, t.status], [1, 'inbox']);

  // Seen in Sent again (a later pass): it stays mail you received.
  ingest(db, account, [msg({ messageId: 'self@x', from: ME, to: [ME], date: T0, subject: 'Reminder' }, { folder: 'Sent' })]);
  assert.equal((db.prepare("SELECT mine FROM messages WHERE message_id = 'self@x'").get() as { mine: number }).mine, 0);
});

test('state on arrival: initial unread from \\Seen; live unread 1; done and bin reopen; a bucket stays; your mail changes nothing', () => {
  const { db, account } = setup();
  ingest(db, account, [msg({ messageId: 'i1@x', from: ROBIN, date: T0 }, { seen: true }), msg({ messageId: 'i2@x', from: JO, date: T0, subject: 'Other' })], 'initial');
  assert.equal(thread(db, threadOf(db, 'i1@x')).unread, 0);
  assert.equal(thread(db, threadOf(db, 'i2@x')).unread, 1);

  db.prepare("INSERT INTO buckets (id, user_id, account_id, name, position, created_at, hue) VALUES ('b1', 'u1', 'a1', 'Soon', 0, 0, 250)").run();
  const done = threadOf(db, 'i1@x');
  const bucketed = threadOf(db, 'i2@x');
  db.prepare("UPDATE threads SET status = 'done', unread = 0 WHERE id = ?").run(done);
  db.prepare("UPDATE threads SET status = 'bucket', bucket_id = 'b1', due = '2025-12-24', kicked_at = 5, unread = 0 WHERE id = ?").run(bucketed);

  // Your own reply: nothing changes.
  ingest(db, account, [msg({ messageId: 'i3@x', from: ME, to: [ROBIN], date: T0 + 1, inReplyTo: 'i1@x' }, { folder: 'Sent' })]);
  assert.equal(thread(db, done).status, 'done');
  assert.equal(thread(db, done).unread, 0);

  ingest(db, account, [msg({ messageId: 'i4@x', from: ROBIN, date: T0 + 2, inReplyTo: 'i3@x' }, { seen: true })]);
  assert.equal(thread(db, done).status, 'inbox');
  assert.equal(thread(db, done).unread, 1);

  ingest(db, account, [msg({ messageId: 'i5@x', from: JO, date: T0 + 3, inReplyTo: 'i2@x' })]);
  const b = thread(db, bucketed);
  assert.deepEqual([b.status, b.bucket_id, b.due, b.kicked_at, b.unread], ['bucket', 'b1', '2025-12-24', 5, 1]);

  // A reply to a binned thread is new again (owner's call, 2026-12-01), like one to a Done thread.
  db.prepare("UPDATE threads SET status = 'trash' WHERE id = ?").run(bucketed);
  ingest(db, account, [msg({ messageId: 'i6@x', from: JO, date: T0 + 4, inReplyTo: 'i5@x' })]);
  assert.equal(thread(db, bucketed).status, 'inbox');
});

test('the same Message-ID is stored once; a sent reply seen in Sent gets its location', () => {
  const { db, account } = setup();
  ingest(db, account, [msg({ messageId: 'dup@x', from: ROBIN, date: T0 })]);
  const r = ingest(db, account, [msg({ messageId: 'dup@x', from: ROBIN, date: T0 }, { folder: 'Archive' })]);
  assert.equal(r.stored, 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM messages WHERE message_id = 'dup@x'").get() as { n: number }).n, 1);

  // A reply sent from reemail is stored with folder '' and uid 0 until Sent shows it.
  const tid = threadOf(db, 'dup@x');
  db.prepare(`INSERT INTO messages (id, account_id, thread_id, folder_path, uidvalidity, uid, message_id, in_reply_to, references_json, subject,
                from_name, from_email, to_json, cc_json, date, body_text, snippet, attachments_json, mine, created_at)
              VALUES ('m-sent', 'a1', ?, '', 0, 0, 'sent-by-reemail@example.com', 'dup@x', '[]', 'Re: Shelf order', 'Sam', 'sam@example.com', '[]', '[]', ?, 'ok', 'ok', '[]', 1, 0)`)
    .run(tid, T0 + 1);
  const seen = msg({ messageId: 'sent-by-reemail@example.com', from: ME, date: T0 + 1 }, { folder: 'Sent' });
  ingest(db, account, [seen]);
  const row = db.prepare("SELECT id, folder_path, uidvalidity, uid FROM messages WHERE message_id = 'sent-by-reemail@example.com'").all().map(r => ({ ...r }));
  assert.deepEqual(row, [{ id: 'm-sent', folder_path: 'Sent', uidvalidity: 7, uid: seen.uid }]);
});

test('waiting on: live mail from the person fills the wait; initial sync and your own mail do not', () => {
  const { db, account } = setup();
  const addWait = (id: string, who: string, email: string | null) =>
    db.prepare("INSERT INTO waits (id, user_id, account_id, who, email, note, created_at, acked) VALUES (?, 'u1', 'a1', ?, ?, '', 0, 1)").run(id, who, email);
  addWait('w-email', 'Robin', 'ROBIN@example.org');
  addWait('w-name', 'jo park', null);
  addWait('w-other', 'Kim', null);

  let r = ingest(db, account, [msg({ messageId: 'old@x', from: ROBIN, date: T0 })], 'initial');
  assert.deepEqual(r.arrivals, []);
  r = ingest(db, account, [msg({ messageId: 'mine@x', from: ME, to: [ROBIN], date: T0 + 1, subject: 'Ping' }, { folder: 'Sent' })]);
  assert.deepEqual(r.arrivals, []);

  r = ingest(db, account, [msg({ messageId: 'new@x', from: ROBIN, date: T0 + 2, subject: 'Answer' })]);
  assert.deepEqual(r.arrivals, [{ waitId: 'w-email', threadId: threadOf(db, 'new@x') }]);
  r = ingest(db, account, [msg({ messageId: 'jo@x', from: JO, date: T0 + 3, subject: 'Hi' })]);
  assert.deepEqual(r.arrivals, [{ waitId: 'w-name', threadId: threadOf(db, 'jo@x') }]);
  const w = { ...db.prepare("SELECT thread_id, arrived_at, acked FROM waits WHERE id = 'w-email'").get() };
  assert.deepEqual(w, { thread_id: threadOf(db, 'new@x'), arrived_at: T0 + 100 * DAY, acked: 0 });
  // A filled wait does not fire again.
  r = ingest(db, account, [msg({ messageId: 'again@x', from: ROBIN, date: T0 + 4, subject: 'More' })]);
  assert.deepEqual(r.arrivals, []);
  assert.equal((db.prepare("SELECT thread_id FROM waits WHERE id = 'w-other'").get() as { thread_id: null }).thread_id, null);
});
