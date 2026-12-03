// Done archives on the mail server, end to end against the fake IMAP server on 127.0.0.1 (see mail-changes-world.ts):
// the core's actions and undo queue the moves, the account runner makes them, and the fake records every command.
// Never a real mailbox. Every person and address here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ListResponse } from 'imapflow';
import { NO_ARCHIVE, NO_SAFE_MOVE, archiveFolderOrNull } from '../src/mail/changes.ts';
import {
  DAY, JO, ROBIN, WRITES, account, count, done, eml, opens, queued, selects, thread, threadOf, twoThreads, uidOf, waitFor, where, world,
} from './mail-changes-world.ts';

test('Done moves only the thread\'s INBOX mail to Archive, the rows follow, and the connection goes back to INBOX read-only', async (t) => {
  const w = await world(t, { mail: twoThreads });
  const { db, imap } = w;
  assert.equal(account(db).archive_path, 'Archive');
  const robin = threadOf(db, 'r1@example.org');
  assert.equal(threadOf(db, 's1@example.com'), robin);

  w.act(done(db, 'r1@example.org'));
  assert.equal(queued(db), 2, 'both INBOX messages queued in the same transaction as the Done');
  await waitFor('the moves', () => queued(db) === 0 && imap.ids('Archive').length === 2);
  await waitFor('back on INBOX', () => opens(imap).at(-1) === 'EXAMINE INBOX');

  assert.deepEqual(imap.ids('Archive'), ['r1@example.org', 'r2@example.org']);
  assert.deepEqual(imap.ids('INBOX'), ['j1@example.net']);
  assert.deepEqual(imap.ids('Sent'), ['s1@example.com'], 'your reply in Sent stays where it is');
  assert.deepEqual(where(db, 'r1@example.org'), { folder_path: 'Archive', uidvalidity: 44, uid: uidOf(imap, 'Archive', 'r1@example.org'), moved_from: 'INBOX' });
  assert.deepEqual(where(db, 'r2@example.org'), { folder_path: 'Archive', uidvalidity: 44, uid: uidOf(imap, 'Archive', 'r2@example.org'), moved_from: 'INBOX' });
  assert.equal(where(db, 's1@example.com').folder_path, 'Sent');
  assert.equal(where(db, 'j1@example.net').folder_path, 'INBOX');

  assert.ok(imap.commands.includes('UID MOVE'));
  for (const c of WRITES) assert.ok(!imap.commands.includes(c), `sent ${c}`);
  assert.deepEqual(selects(imap), ['SELECT INBOX'], 'only the folder moved from is opened read-write');
  assert.deepEqual(account(db), { sync_state: 'ok', sync_error: null, archive_path: 'Archive', trash_path: 'Trash' });
  assert.equal(thread(db, robin).status, 'done');
});

test('a batch of Dones, then undo moves exactly those back, and the INBOX sync does not take them for new mail', async (t) => {
  const w = await world(t, {
    mail: imap => {
      twoThreads(imap);
      imap.add('INBOX', eml({ id: 'k1@example.biz', from: 'Kim Lee <kim@example.biz>', subject: 'Contract', date: new Date(Date.now() - DAY) }), { seen: true });
    },
  });
  const { db, imap } = w;
  db.prepare("INSERT INTO waits (id, user_id, account_id, who, email, note, created_at, acked) VALUES ('w1', 'u1', 'a1', 'Jo', 'jo@example.net', 'lunch', 0, 0)").run();
  const messagesBefore = count(db, 'SELECT COUNT(*) AS n FROM messages');
  const threadsBefore = count(db, 'SELECT COUNT(*) AS n FROM threads');

  w.act(done(db, 'r1@example.org'), done(db, 'j1@example.net'));
  await waitFor('the batch archived', () => queued(db) === 0 && imap.ids('Archive').length === 3);
  assert.deepEqual(imap.ids('INBOX'), ['k1@example.biz']);

  assert.equal(w.undo(), 'done');
  assert.equal(queued(db), 3, 'the moves back are queued in the same transaction as the undo');
  await waitFor('the moves back', () => queued(db) === 0 && imap.ids('Archive').length === 0);
  await waitFor('INBOX read again', () => opens(imap).at(-1) === 'EXAMINE INBOX' && imap.commands.at(-1) === 'IDLE');

  assert.deepEqual(imap.ids('INBOX').sort(), ['j1@example.net', 'k1@example.biz', 'r1@example.org', 'r2@example.org']);
  for (const id of ['r1@example.org', 'r2@example.org', 'j1@example.net']) {
    assert.deepEqual(where(db, id), { folder_path: 'INBOX', uidvalidity: 11, uid: uidOf(imap, 'INBOX', id), moved_from: null });
  }
  // Not new mail: nothing stored twice, no new thread, still read, back in the inbox, and no wait arrival.
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM messages'), messagesBefore);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM threads'), threadsBefore);
  assert.deepEqual(thread(db, threadOf(db, 'r1@example.org')), { status: 'inbox', unread: 0 });
  assert.deepEqual(thread(db, threadOf(db, 'j1@example.net')), { status: 'inbox', unread: 0 });
  assert.deepEqual(w.arrivals, []);
  assert.equal(account(db).sync_state, 'ok');
  for (const c of WRITES) assert.ok(!imap.commands.includes(c), `sent ${c}`);
});

test('a new reply to a Done thread leaves the archived mail in the archive, and undo then moves nothing', async (t) => {
  const w = await world(t, { mail: twoThreads });
  const { db, imap } = w;
  w.act(done(db, 'j1@example.net'));
  await waitFor('archived', () => queued(db) === 0 && imap.ids('Archive').length === 1);

  imap.add('INBOX', eml({ id: 'j2@example.net', from: JO, subject: 'Re: Lunch?', inReplyTo: 'j1@example.net', date: new Date() }));
  await waitFor('the reply', () => count(db, "SELECT COUNT(*) AS n FROM messages WHERE message_id = 'j2@example.net'") === 1);
  assert.deepEqual(thread(db, threadOf(db, 'j1@example.net')), { status: 'inbox', unread: 1 });
  assert.equal(where(db, 'j1@example.net').moved_from, null);

  assert.equal(w.undo(), 'done (it had all changed since, so nothing was put back)');
  assert.equal(queued(db), 0);
  await new Promise(r => setTimeout(r, 300));
  assert.deepEqual(imap.ids('Archive'), ['j1@example.net']);
  assert.equal(where(db, 'j1@example.net').folder_path, 'Archive');
});

test('with no Archive folder the account says so and the moves wait until there is one', async (t) => {
  const w = await world(t, { archive: 'none', mail: twoThreads });
  const { db, imap } = w;
  assert.equal(account(db).archive_path, null);
  w.act(done(db, 'j1@example.net'));
  await waitFor('the account error', () => account(db).sync_error === NO_ARCHIVE);
  assert.equal(account(db).sync_state, 'error');
  const move = db.prepare('SELECT attempts, last_error FROM mail_changes').get() as { attempts: number; last_error: string };
  assert.ok(move.attempts >= 1);
  assert.equal(move.last_error, NO_ARCHIVE);
  assert.deepEqual(imap.ids('INBOX'), ['r1@example.org', 'r2@example.org', 'j1@example.net']);
  assert.ok(!imap.commands.includes('SELECT') && !imap.commands.includes('UID MOVE'));

  // Someone makes one in another mail client: reemail finds it on the next try and the error clears.
  imap.addBox('Archive', 44, '\\HasNoChildren \\Archive');
  w.engine.changesQueued('a1');
  await waitFor('the move', () => queued(db) === 0 && imap.ids('Archive').length === 1);
  await waitFor('the error cleared', () => account(db).sync_state === 'ok');
  assert.deepEqual(account(db), { sync_state: 'ok', sync_error: null, archive_path: 'Archive', trash_path: 'Trash' });
});

test('without MOVE it copies, flags and UID EXPUNGEs when the server has UIDPLUS, and never sends a plain EXPUNGE', async (t) => {
  const w = await world(t, { caps: ['IMAP4rev1', 'IDLE', 'UIDPLUS'], mail: twoThreads });
  const { db, imap } = w;
  // Marked deleted in another mail client: a plain EXPUNGE would remove it too.
  imap.add('INBOX', eml({ id: 'x1@example.org', from: ROBIN, subject: 'Old', date: new Date(Date.now() - DAY) }), { seen: true }).flags.add('\\Deleted');

  w.act(done(db, 'j1@example.net'));
  await waitFor('the move', () => queued(db) === 0 && imap.ids('Archive').length === 1);
  assert.deepEqual(imap.ids('INBOX'), ['r1@example.org', 'r2@example.org', 'x1@example.org']);
  assert.deepEqual(where(db, 'j1@example.net'), { folder_path: 'Archive', uidvalidity: 44, uid: uidOf(imap, 'Archive', 'j1@example.net'), moved_from: 'INBOX' });
  for (const c of ['UID COPY', 'UID STORE', 'UID EXPUNGE']) assert.ok(imap.commands.includes(c), `sent ${c}`);
  assert.ok(!imap.commands.includes('EXPUNGE'), 'never a plain EXPUNGE');
  assert.ok(!imap.commands.includes('UID MOVE'));
});

test('with neither MOVE nor UIDPLUS it refuses before sending anything, and keeps the queue', async (t) => {
  const w = await world(t, { caps: ['IMAP4rev1', 'IDLE'], mail: twoThreads });
  const { db, imap } = w;
  w.act(done(db, 'j1@example.net'));
  await waitFor('the account error', () => account(db).sync_error === NO_SAFE_MOVE);
  assert.equal(account(db).sync_state, 'error');
  assert.equal(queued(db), 1);
  for (const c of ['SELECT', 'UID MOVE', ...WRITES]) assert.ok(!imap.commands.includes(c), `sent ${c}`);
  assert.deepEqual(imap.ids('Archive'), []);
});

test('a restart mid-queue resumes, including a move the server made before reemail recorded it', async (t) => {
  const w = await world(t, { mail: twoThreads });
  const { db, imap } = w;
  await w.engine.stop();
  w.act(done(db, 'r1@example.org'), done(db, 'j1@example.net'));
  assert.equal(queued(db), 3);
  // As if the server made the first move and reemail stopped before recording it.
  imap.moveAside('INBOX', uidOf(imap, 'INBOX', 'r1@example.org'), 'Archive');

  await w.restart();
  await waitFor('the queue worked through', () => queued(db) === 0 && imap.ids('Archive').length === 3);
  assert.deepEqual(imap.ids('INBOX'), []);
  for (const id of ['r1@example.org', 'r2@example.org', 'j1@example.net']) {
    assert.deepEqual(where(db, id), { folder_path: 'Archive', uidvalidity: 44, uid: uidOf(imap, 'Archive', id), moved_from: 'INBOX' });
  }
  assert.ok(w.log.some(l => l.includes('found a message already moved from INBOX to Archive')), w.log.join('\n'));
  assert.equal(account(db).sync_state, 'ok');
});

test('a message gone from the folder it was to move from is dropped from the queue without an error', async (t) => {
  const w = await world(t, { mail: twoThreads });
  const { db, imap } = w;
  await w.engine.stop();
  w.act(done(db, 'j1@example.net'));
  const before = where(db, 'j1@example.net');
  imap.remove('INBOX', uidOf(imap, 'INBOX', 'j1@example.net'));

  await w.restart();
  await waitFor('the move dropped', () => queued(db) === 0);
  await waitFor('in sync', () => account(db).sync_state === 'ok');
  assert.deepEqual(account(db), { sync_state: 'ok', sync_error: null, archive_path: 'Archive', trash_path: 'Trash' });
  assert.deepEqual(where(db, 'j1@example.net'), before);
  assert.ok(w.log.some(l => l.includes('is no longer in INBOX; left as it is')), w.log.join('\n'));
  assert.ok(!imap.commands.includes('UID MOVE'));
});

test('undo\'s message showing up in INBOX before its move is recorded is not new mail, and the move is then dropped', async (t) => {
  const w = await world(t, { mail: twoThreads });
  const { db, imap } = w;
  db.prepare("INSERT INTO waits (id, user_id, account_id, who, email, note, created_at, acked) VALUES ('w1', 'u1', 'a1', 'Jo', 'jo@example.net', 'lunch', 0, 0)").run();
  w.act(done(db, 'j1@example.net'));
  await waitFor('archived', () => queued(db) === 0 && imap.ids('Archive').length === 1);

  // The move back fails, and shows on the account while it does.
  imap.refuseMoves = '[OVERQUOTA] Mailbox is full';
  w.undo();
  await waitFor('the account error', () => account(db).sync_state === 'error');
  assert.equal(account(db).sync_error, '1 email could not be moved back from the archive: The IMAP server 127.0.0.1 reported a problem: Mailbox is full');
  assert.equal(queued(db), 1);
  const move = db.prepare('SELECT attempts, last_error, started_at FROM mail_changes').get() as { attempts: number; last_error: string; started_at: number | null };
  assert.ok(move.attempts >= 1 && move.started_at !== null);
  assert.equal(move.last_error, 'The IMAP server 127.0.0.1 reported a problem: Mailbox is full');

  // Meanwhile the message reaches INBOX (the server made the move after all, or another client did) and IDLE reports it.
  const uid = imap.moveAside('Archive', uidOf(imap, 'Archive', 'j1@example.net'), 'INBOX');
  await waitFor('the row following it', () => where(db, 'j1@example.net').uid === uid);
  assert.deepEqual(where(db, 'j1@example.net'), { folder_path: 'INBOX', uidvalidity: 11, uid, moved_from: null });
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM messages WHERE message_id = 'j1@example.net'"), 1);
  assert.deepEqual(thread(db, threadOf(db, 'j1@example.net')), { status: 'inbox', unread: 0 });
  assert.deepEqual(w.arrivals, []);

  // The queued move finds it already there and is dropped; the error clears.
  imap.refuseMoves = null;
  w.engine.changesQueued('a1');
  await waitFor('the queue empty and the error cleared', () => queued(db) === 0 && account(db).sync_state === 'ok');
  assert.equal(account(db).sync_error, null);
  assert.deepEqual(imap.ids('Archive'), []);
  assert.equal(imap.ids('INBOX').filter(id => id === 'j1@example.net').length, 1);
  assert.ok(w.log.some(l => l.includes('a message is already in INBOX')), w.log.join('\n'));
});

test('undo before the move is made takes the queued move back, and nothing reaches the server', async (t) => {
  const w = await world(t, { mail: twoThreads });
  const { db, imap } = w;
  await w.engine.stop();
  w.act(done(db, 'r1@example.org'));
  assert.equal(queued(db), 2);
  w.undo();
  assert.equal(queued(db), 0);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM messages WHERE moved_from IS NOT NULL'), 0);
  // Done again after that undo queues afresh.
  w.act(done(db, 'r1@example.org'));
  w.undo();
  await w.restart();
  await waitFor('in sync', () => account(db).sync_state === 'ok' && imap.commands.at(-1) === 'IDLE');
  assert.ok(!imap.commands.includes('SELECT') && !imap.commands.includes('UID MOVE'));
  assert.deepEqual(imap.ids('Archive'), []);
});

test('an email that arrived twice (one Message-ID, two copies in INBOX) is marked read and archived whole, and undo brings both back', async (t) => {
  const w = await world(t, {
    mail: imap => {
      // Sent to you with another of your addresses in Cc, both delivering here: two deliveries of one email.
      const twice = eml({ id: 'c1@example.org', from: ROBIN, subject: 'Shelf order', date: new Date(Date.now() - DAY) });
      imap.add('INBOX', twice);
      imap.add('INBOX', eml({ id: 'j1@example.net', from: JO, subject: 'Lunch?', date: new Date(Date.now() - DAY) }), { seen: true });
      imap.add('INBOX', twice);
    },
  });
  const { db, imap } = w;
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM messages WHERE message_id = 'c1@example.org'"), 1, 'reemail stores the email once');
  const robin = threadOf(db, 'c1@example.org');
  assert.deepEqual(thread(db, robin), { status: 'inbox', unread: 1 });

  w.act(done(db, 'c1@example.org'));
  await waitFor('both copies archived', () => queued(db) === 0 && imap.ids('Archive').length === 2);
  assert.deepEqual(imap.ids('INBOX'), ['j1@example.net']);
  assert.deepEqual(imap.ids('Archive'), ['c1@example.org', 'c1@example.org']);
  assert.ok(imap.boxes.get('Archive')!.messages.every(m => m.flags.has('\\Seen')), 'both copies marked read');
  const archived = imap.boxes.get('Archive')!.messages.map(m => m.uid);
  assert.deepEqual(where(db, 'c1@example.org'), { folder_path: 'Archive', uidvalidity: 44, uid: Math.min(...archived), moved_from: 'INBOX' });
  assert.ok(w.log.some(l => l.includes('moved a message from INBOX to Archive (2 copies of it)')), w.log.join('\n'));

  assert.equal(w.undo(), 'done');
  await waitFor('both copies back', () => queued(db) === 0 && imap.ids('Archive').length === 0);
  await waitFor('INBOX read again', () => opens(imap).at(-1) === 'EXAMINE INBOX' && imap.commands.at(-1) === 'IDLE');
  assert.deepEqual(imap.ids('INBOX').sort(), ['c1@example.org', 'c1@example.org', 'j1@example.net']);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM messages WHERE message_id = 'c1@example.org'"), 1, 'still stored once, not new mail');
  assert.equal(thread(db, robin).status, 'inbox');
  for (const c of ['EXPUNGE', 'UID EXPUNGE', 'UID COPY']) assert.ok(!imap.commands.includes(c), `sent ${c}`);
  assert.equal(account(db).sync_state, 'ok');
});

test('the Archive folder is the one flagged \\Archive, else a top-level folder named Archive', () => {
  const folder = (path: string, extra: Partial<ListResponse> = {}) =>
    ({ path, parent: path.split('/').slice(0, -1), flags: new Set<string>(), ...extra }) as unknown as ListResponse;
  assert.equal(archiveFolderOrNull([folder('INBOX'), folder('Archive'), folder('Old mail', { specialUse: '\\Archive', specialUseSource: 'extension' })]), 'Old mail');
  assert.equal(archiveFolderOrNull([folder('INBOX'), folder('archive')]), 'archive');
  assert.equal(archiveFolderOrNull([folder('INBOX'), folder('Projects/Archive'), folder('Archives', { specialUse: '\\Archive', specialUseSource: 'name' })]), null);
  assert.equal(archiveFolderOrNull([folder('Archive', { flags: new Set(['\\Noselect']) })]), null);
});
