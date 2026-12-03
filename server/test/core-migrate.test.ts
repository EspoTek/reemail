// The round-three migration of buckets to mail accounts, run on a database made at migration 3 as the live server has
// it: buckets with mail in them go to that mail's account (copied when two accounts used one), unused buckets go, and
// the old undo history is dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, migrate, runMigration } from '../src/db.ts';

function atMigration3(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const m of MIGRATIONS.slice(0, 3)) runMigration(db, m);
  db.exec('PRAGMA user_version = 3');
  return db;
}

test('migration 4 gives each bucket with mail to that mail\'s account, copying it for a second account', () => {
  const db = atMigration3();
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'sam@example.test', 'Sam', 'x', 0)").run();
  for (const [id, email, position] of [['acct-b', 'b@example.test', 1], ['acct-a', 'a@example.test', 0]] as const) {
    db.prepare(`INSERT INTO mail_accounts (id, user_id, email, name, position, imap_host, imap_port, imap_tls, imap_username, imap_password_enc,
        smtp_host, smtp_port, smtp_tls, smtp_username, smtp_password_enc, created_at, sync_state)
      VALUES (?, 'u1', ?, 'Sam', ?, 'imap.example.test', 993, 'tls', 'sam', 'x', 'smtp.example.test', 465, 'tls', 'sam', 'x', 0, 'ok')`).run(id, email, position);
  }
  ['Reply', 'Do', 'Money', 'Read', 'Keep', 'Tax'].forEach((name, position) => {
    db.prepare("INSERT INTO buckets (id, user_id, name, position, created_at) VALUES (?, 'u1', ?, ?, 0)").run(`bucket-${name}`, name, position);
  });
  const threads: [string, string, string, string | null][] = [
    ['t-a-reply', 'acct-a', 'bucket', 'bucket-Reply'],
    ['t-a-do', 'acct-a', 'bucket', 'bucket-Do'],
    ['t-a-money', 'acct-a', 'done', 'bucket-Money'],    // Done from Money: still points at it
    ['t-b-reply', 'acct-b', 'bucket', 'bucket-Reply'],
    ['t-b-reply2', 'acct-b', 'trash', 'bucket-Reply'],
    ['t-b-do', 'acct-b', 'inbox', 'bucket-Do'],         // new mail in a thread Done from Do
    ['t-b-read', 'acct-b', 'bucket', 'bucket-Read'],
    ['t-b-new', 'acct-b', 'inbox', null],
  ];
  for (const [id, account, status, bucket] of threads) {
    db.prepare(`INSERT INTO threads (id, user_id, account_id, subject, from_name, from_email, date, snippet, has_incoming, status, bucket_id,
        due, kicked_at, unread, created_at, updated_at) VALUES (?, 'u1', ?, 'S', 'F', 'f@example.test', 0, '', 1, ?, ?, NULL, NULL, 0, 0, 0)`)
      .run(id, account, status, bucket);
  }
  db.prepare("INSERT INTO undo_log (user_id, label, inverse_json, created_at) VALUES ('u1', 'Moved to Reply', '[]', 0)").run();

  migrate(db);

  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);
  const buckets = db.prepare(`SELECT b.id, b.account_id, b.name, b.position FROM buckets b JOIN mail_accounts a ON a.id = b.account_id
    ORDER BY a.position, b.position`).all() as { id: string; account_id: string; name: string; position: number }[];
  assert.deepEqual(buckets.map((b) => [b.account_id, b.position, b.name]), [
    ['acct-a', 0, 'Reply'], ['acct-a', 1, 'Do'], ['acct-a', 2, 'Money'],
    ['acct-b', 0, 'Reply'], ['acct-b', 1, 'Do'], ['acct-b', 2, 'Read'],
  ], 'unused buckets (Keep, Tax) are gone; positions run 0..n-1 per account in the old order');
  const byKey = new Map(buckets.map((b) => [`${b.account_id}:${b.name}`, b.id]));
  assert.equal(byKey.get('acct-a:Reply'), 'bucket-Reply', 'the first account keeps the row');
  assert.equal(byKey.get('acct-b:Read'), 'bucket-Read', 'a bucket only one account used stays that account\'s');
  assert.notEqual(byKey.get('acct-b:Reply'), 'bucket-Reply');
  assert.match(byKey.get('acct-b:Reply')!, /^[0-9a-f]{18}$/);

  const pointing = Object.fromEntries((db.prepare('SELECT id, bucket_id FROM threads').all() as { id: string; bucket_id: string | null }[])
    .map((t) => [t.id, t.bucket_id]));
  assert.deepEqual(pointing, {
    't-a-reply': 'bucket-Reply', 't-a-do': 'bucket-Do', 't-a-money': 'bucket-Money',
    't-b-reply': byKey.get('acct-b:Reply'), 't-b-reply2': byKey.get('acct-b:Reply'), 't-b-do': byKey.get('acct-b:Do'),
    't-b-read': 'bucket-Read', 't-b-new': null,
  }, 'every thread points at its own account\'s bucket, in any status, and none lost its bucket');
  const statuses = db.prepare("SELECT COUNT(*) AS n FROM threads WHERE status = 'bucket'").get() as { n: number };
  assert.equal(statuses.n, 4, 'statuses are untouched');

  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'undo_log'").get() as { n: number }).n, 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM history').get() as { n: number }).n, 0, 'the old undo history is cleared');
  assert.throws(() => db.prepare("INSERT INTO buckets (id, user_id, name, position, created_at, hue) VALUES ('b-x', 'u1', 'X', 0, 0, 250)").run(), /account_id is required/);
  assert.throws(() => db.prepare("UPDATE buckets SET account_id = NULL WHERE id = 'bucket-Do'").run(), /account_id is required/);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

  // Removing an account takes its buckets with it.
  db.prepare("DELETE FROM mail_accounts WHERE id = 'acct-b'").run();
  assert.deepEqual((db.prepare('SELECT name FROM buckets ORDER BY position').all() as { name: string }[]).map((b) => b.name), ['Reply', 'Do', 'Money']);
});

test('migration 4 on a server with no buckets in use leaves none', () => {
  const db = atMigration3();
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'sam@example.test', 'Sam', 'x', 0)").run();
  for (const [i, name] of ['Reply', 'Do'].entries()) db.prepare("INSERT INTO buckets (id, user_id, name, position, created_at) VALUES (?, 'u1', ?, ?, 0)").run(`b-${i}`, name, i);
  migrate(db);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM buckets').get() as { n: number }).n, 0);
});

test('migration 5 gives each existing bucket a hue, user by user in the order they are shown, and makes hues required', () => {
  const db = atMigration3();
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'sam@example.test', 'Sam', 'x', 0)").run();
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u2', 'jo@example.test', 'Jo', 'x', 0)").run();
  for (const [id, user, email, position] of [['acct-b', 'u1', 'b@example.test', 1], ['acct-a', 'u1', 'a@example.test', 0], ['acct-j', 'u2', 'j@example.test', 0]] as const) {
    db.prepare(`INSERT INTO mail_accounts (id, user_id, email, name, position, imap_host, imap_port, imap_tls, imap_username, imap_password_enc,
        smtp_host, smtp_port, smtp_tls, smtp_username, smtp_password_enc, created_at, sync_state)
      VALUES (?, ?, ?, 'Sam', ?, 'imap.example.test', 993, 'tls', 'sam', 'x', 'smtp.example.test', 465, 'tls', 'sam', 'x', 0, 'ok')`).run(id, user, email, position);
  }
  runMigration(db, MIGRATIONS[3]!);   // up to migration 4, so the buckets below are made as the live server had them
  db.exec('PRAGMA user_version = 4');
  const add = db.prepare('INSERT INTO buckets (id, user_id, account_id, name, position, created_at) VALUES (?, ?, ?, ?, ?, 0)');
  for (const [id, user, account, position] of [['b-later', 'u1', 'acct-b', 0], ['a-second', 'u1', 'acct-a', 1], ['a-first', 'u1', 'acct-a', 0], ['j-only', 'u2', 'acct-j', 0]] as const) {
    add.run(id, user, account, id, position);
  }
  migrate(db);
  const hues = Object.fromEntries((db.prepare('SELECT id, hue FROM buckets').all() as { id: string; hue: number }[]).map((b) => [b.id, b.hue]));
  assert.deepEqual(hues, { 'a-first': 250, 'a-second': 70, 'b-later': 340, 'j-only': 250 }, 'account order, then bucket order; each user has their own wheel');
  assert.throws(() => db.prepare("INSERT INTO buckets (id, user_id, account_id, name, position, created_at) VALUES ('b-x', 'u1', 'acct-a', 'X', 2, 0)").run(), /hue is required/);
});

test('migration 6 makes mail found in INBOX from your own address mail you received, and drops has_incoming', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const m of MIGRATIONS.slice(0, 5)) runMigration(db, m);
  db.exec('PRAGMA user_version = 5');
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'sam@example.test', 'Sam', 'x', 0)").run();
  db.prepare(`INSERT INTO mail_accounts (id, user_id, email, name, position, imap_host, imap_port, imap_tls, imap_username, imap_password_enc,
      smtp_host, smtp_port, smtp_tls, smtp_username, smtp_password_enc, created_at, sync_state, sent_path)
    VALUES ('a1', 'u1', 'sam@example.test', 'Sam', 0, 'imap.example.test', 993, 'tls', 'sam', 'x', 'smtp.example.test', 465, 'tls', 'sam', 'x', 0, 'ok', 'Sent Items')`).run();
  db.prepare("INSERT INTO folder_sync (account_id, path, role, uidvalidity, last_uid) VALUES ('a1', 'Sent Items', 'sent', 1, 9), ('a1', 'INBOX', 'inbox', 1, 9)").run();
  const addThread = (id: string, status: string, hasIncoming: number) => db.prepare(`INSERT INTO threads (id, user_id, account_id, subject,
      from_name, from_email, date, snippet, has_incoming, status, bucket_id, due, kicked_at, unread, created_at, updated_at)
    VALUES (?, 'u1', 'a1', 'S', 'F', 'f@example.test', 0, '', ?, ?, NULL, NULL, NULL, 0, 0, 0)`).run(id, hasIncoming, status);
  const addMessage = (id: string, thread: string, folder: string, uid: number, mine: number, from: string, date: number) =>
    db.prepare(`INSERT INTO messages (id, account_id, thread_id, folder_path, uidvalidity, uid, message_id, in_reply_to, references_json, subject,
        from_name, from_email, to_json, cc_json, date, body_text, snippet, attachments_json, mine, created_at)
      VALUES (?, 'a1', ?, ?, 1, ?, ?, NULL, '[]', ?, 'N', ?, '[{"name":"Sam","email":"sam@example.test"}]', '[]', ?, 'b', ?, '[]', ?, 0)`)
      .run(id, thread, folder, uid, id + '@x', 'Subject ' + id, from, date, 'snippet ' + id, mine);
  addThread('t-order', 'inbox', 0);
  addMessage('order', 't-order', 'INBOX', 1, 1, 'sam@example.test', 10);
  addThread('t-note', 'done', 0);
  addMessage('note', 't-note', 'Archive', 2, 1, 'sam@example.test', 20);
  addThread('t-sent', 'inbox', 0);
  addMessage('sent', 't-sent', 'Sent Items', 3, 1, 'sam@example.test', 30);
  addMessage('unseen', 't-sent', '', 0, 1, 'sam@example.test', 40);

  migrate(db);

  const mine = Object.fromEntries((db.prepare('SELECT id, mine FROM messages').all() as { id: string; mine: number }[]).map((m) => [m.id, m.mine]));
  assert.deepEqual(mine, { order: 0, note: 0, sent: 1, unseen: 1 });
  const threads = Object.fromEntries((db.prepare('SELECT id, status, subject FROM threads').all() as
    { id: string; status: string; subject: string }[]).map((t) => [t.id, [t.status, t.subject]]));
  assert.deepEqual(threads, {
    't-order': ['inbox', 'Subject order'],
    't-note': ['done', 'Subject note'],
    't-sent': ['inbox', 'S'],
  }, 'statuses are untouched; only threads with such mail are summarised again');
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('threads') WHERE name = 'has_incoming'").get() as { n: number }).n, 0);
});

test('migration 7 rebuilds threads and folder_sync with foreign keys off, losing nothing, and turns them back on', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const m of MIGRATIONS.slice(0, 6)) runMigration(db, m);
  db.exec('PRAGMA user_version = 6');
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'sam@example.test', 'Sam', 'x', 0)").run();
  db.prepare(`INSERT INTO mail_accounts (id, user_id, email, name, position, imap_host, imap_port, imap_tls, imap_username, imap_password_enc,
      smtp_host, smtp_port, smtp_tls, smtp_username, smtp_password_enc, created_at, sync_state)
    VALUES ('a1', 'u1', 'sam@example.test', 'Sam', 0, 'imap.example.test', 993, 'tls', 'sam', 'x', 'smtp.example.test', 465, 'tls', 'sam', 'x', 0, 'ok')`).run();
  db.prepare("INSERT INTO buckets (id, user_id, account_id, name, position, created_at, hue) VALUES ('b1', 'u1', 'a1', 'Pay', 0, 0, 250)").run();
  db.prepare(`INSERT INTO threads (id, user_id, account_id, subject, from_name, from_email, date, snippet, status, bucket_id, due, kicked_at,
      unread, created_at, updated_at) VALUES ('t1', 'u1', 'a1', 'Invoice', 'Jules', 'jules@example.test', 5, 'pay', 'bucket', 'b1', '2026-12-24', NULL, 1, 1, 2)`).run();
  db.prepare(`INSERT INTO messages (id, account_id, thread_id, folder_path, uidvalidity, uid, message_id, in_reply_to, references_json, subject,
      from_name, from_email, to_json, cc_json, date, body_text, snippet, attachments_json, mine, created_at)
    VALUES ('m1', 'a1', 't1', 'INBOX', 1, 1, 'm1@x', NULL, '[]', 'Invoice', 'Jules', 'jules@example.test', '[]', '[]', 5, 'pay', 'pay', '[]', 0, 0)`).run();
  db.prepare("INSERT INTO todos (id, user_id, text, due, thread_id, account_id, created_at, done_at) VALUES ('d1', 'u1', 'Pay it', NULL, 't1', 'a1', 0, NULL)").run();
  db.prepare("INSERT INTO folder_sync (account_id, path, role, uidvalidity, last_uid) VALUES ('a1', 'INBOX', 'inbox', 1, 1)").run();

  migrate(db);

  assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1);
  assert.deepEqual({ ...db.prepare('SELECT status, bucket_id, due, unread, subject FROM threads').get() }, { status: 'bucket', bucket_id: 'b1', due: '2026-12-24', unread: 1, subject: 'Invoice' });
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n, 1, 'no message went with the old threads table');
  assert.equal((db.prepare("SELECT thread_id FROM todos WHERE id = 'd1'").get() as { thread_id: string }).thread_id, 't1');
  assert.deepEqual({ ...db.prepare('SELECT path, role, last_uid FROM folder_sync').get() }, { path: 'INBOX', role: 'inbox', last_uid: 1 });
  db.prepare("UPDATE threads SET status = 'spam' WHERE id = 't1'").run();
  db.prepare("INSERT INTO folder_sync (account_id, path, role, uidvalidity, last_uid) VALUES ('a1', 'Junk', 'junk', 1, 0)").run();
  assert.throws(() => db.prepare("UPDATE threads SET status = 'lost' WHERE id = 't1'").run(), /CHECK/);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  // The rebuilt threads table is still the one messages point at: deleting a thread takes its messages with it.
  db.prepare("DELETE FROM threads WHERE id = 't1'").run();
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n, 0);
});

test('migration 8 files threads in new mail holding only mail you sent to others as Done, and nothing else', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const m of MIGRATIONS.slice(0, 7)) runMigration(db, m);
  db.exec('PRAGMA user_version = 7');
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'sam@example.test', 'Sam', 'x', 0)").run();
  // Two accounts: mail to either address is mail to yourself.
  for (const [id, email] of [['a1', 'sam@example.test'], ['a2', 'Shop@Example.test']] as const) {
    db.prepare(`INSERT INTO mail_accounts (id, user_id, email, name, position, imap_host, imap_port, imap_tls, imap_username, imap_password_enc,
        smtp_host, smtp_port, smtp_tls, smtp_username, smtp_password_enc, created_at, sync_state)
      VALUES (?, 'u1', ?, 'Sam', 0, 'imap.example.test', 993, 'tls', 'sam', 'x', 'smtp.example.test', 465, 'tls', 'sam', 'x', 0, 'ok')`).run(id, email);
  }
  db.prepare("INSERT INTO buckets (id, user_id, account_id, name, position, created_at, hue) VALUES ('b1', 'u1', 'a1', 'Pay', 0, 0, 250)").run();
  const addThread = (id: string, status: string) => db.prepare(`INSERT INTO threads (id, user_id, account_id, subject, from_name, from_email,
      date, snippet, status, bucket_id, due, kicked_at, unread, created_at, updated_at)
    VALUES (?, 'u1', 'a1', 'S', 'F', 'f@example.test', 0, '', ?, ?, NULL, NULL, 0, 0, 0)`).run(id, status, status === 'bucket' ? 'b1' : null);
  const jo = { name: 'Jo', email: 'jo@example.test' };
  let uid = 0;
  const addMessage = (id: string, thread: string, mine: number, to: object[], cc: object[] = []) =>
    db.prepare(`INSERT INTO messages (id, account_id, thread_id, folder_path, uidvalidity, uid, message_id, in_reply_to, references_json, subject,
        from_name, from_email, to_json, cc_json, date, body_text, snippet, attachments_json, mine, created_at)
      VALUES (?, 'a1', ?, ?, 1, ?, ?, NULL, '[]', 'S', 'N', ?, ?, ?, 0, 'b', 's', '[]', ?, 0)`)
      .run(id, thread, mine ? 'Sent' : 'INBOX', ++uid, id + '@x', mine ? 'sam@example.test' : jo.email, JSON.stringify(to), JSON.stringify(cc), mine);
  addThread('t-others', 'inbox'); addMessage('o1', 't-others', 1, [jo]); addMessage('o2', 't-others', 1, [jo]);
  addThread('t-self', 'inbox'); addMessage('s1', 't-self', 1, [{ name: 'Sam', email: 'sam@example.test' }]);
  addThread('t-cc-shop', 'inbox'); addMessage('c1', 't-cc-shop', 1, [jo], [{ name: '', email: 'shop@example.TEST' }]);
  addThread('t-replied', 'inbox'); addMessage('r1', 't-replied', 1, [jo]); addMessage('r2', 't-replied', 0, [{ name: 'Sam', email: 'sam@example.test' }]);
  addThread('t-bucket', 'bucket'); addMessage('b1m', 't-bucket', 1, [jo]);

  migrate(db);

  const status = Object.fromEntries((db.prepare('SELECT id, status FROM threads').all() as { id: string; status: string }[]).map((t) => [t.id, t.status]));
  assert.deepEqual(status, { 't-others': 'done', 't-self': 'inbox', 't-cc-shop': 'inbox', 't-replied': 'inbox', 't-bucket': 'bucket' });
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);
});

test('migration 9 leaves every existing bucket off the Everything home page, and the flag is only ever 0 or 1', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const m of MIGRATIONS.slice(0, 8)) runMigration(db, m);
  db.exec('PRAGMA user_version = 8');
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'sam@example.test', 'Sam', 'x', 0)").run();
  db.prepare(`INSERT INTO mail_accounts (id, user_id, email, name, position, imap_host, imap_port, imap_tls, imap_username, imap_password_enc,
      smtp_host, smtp_port, smtp_tls, smtp_username, smtp_password_enc, created_at, sync_state)
    VALUES ('a1', 'u1', 'sam@example.test', 'Sam', 0, 'imap.example.test', 993, 'tls', 'sam', 'x', 'smtp.example.test', 465, 'tls', 'sam', 'x', 0, 'ok')`).run();
  db.prepare("INSERT INTO buckets (id, user_id, account_id, name, position, created_at, hue) VALUES ('b1', 'u1', 'a1', 'Pay', 0, 0, 250)").run();

  migrate(db);

  assert.equal((db.prepare("SELECT on_everything_home FROM buckets WHERE id = 'b1'").get() as { on_everything_home: number }).on_everything_home, 0);
  assert.throws(() => db.prepare("UPDATE buckets SET on_everything_home = 2 WHERE id = 'b1'").run(), /CHECK constraint failed/);
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);
});
