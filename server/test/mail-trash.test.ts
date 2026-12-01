// Bin moves mail to the Trash on the mail server, end to end against the fake IMAP server on 127.0.0.1 (see
// mail-changes-world.ts): Bin from new mail and from Done, Bin to Done, out of Bin by undo and by an action, a server
// without a Trash folder, and queued moves taken back before they are made. Every person and address here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ListResponse } from 'imapflow';
import { NO_SAFE_MOVE, NO_TRASH, trashFolderOrNull } from '../src/mail/changes.ts';
import {
  JO, WRITES, account, bin, count, done, eml, opens, queued, selects, thread, threadOf, twoThreads, uidOf, waitFor, where, world,
} from './mail-changes-world.ts';

test('Bin moves only the thread\'s INBOX mail to the Trash, and undo moves it back without it looking like new mail', async (t) => {
  const w = await world(t, { mail: twoThreads });
  const { db, imap } = w;
  assert.equal(account(db).trash_path, 'Trash');
  const robin = threadOf(db, 'r1@example.org');
  const messagesBefore = count(db, 'SELECT COUNT(*) AS n FROM messages');

  w.act(bin(db, 'r1@example.org'));
  assert.equal(queued(db), 2, 'both INBOX messages queued in the same transaction as the Bin');
  await waitFor('the moves', () => queued(db) === 0 && imap.ids('Trash').length === 2);
  assert.deepEqual(imap.ids('Trash'), ['r1@example.org', 'r2@example.org']);
  assert.deepEqual(imap.ids('INBOX'), ['j1@example.net']);
  assert.deepEqual(imap.ids('Sent'), ['s1@example.com'], 'your reply in Sent stays where it is');
  for (const id of ['r1@example.org', 'r2@example.org']) {
    assert.deepEqual(where(db, id), { folder_path: 'Trash', uidvalidity: 55, uid: uidOf(imap, 'Trash', id), moved_from: 'INBOX' });
  }
  assert.equal(thread(db, robin).status, 'trash');

  assert.equal(w.undo(), 'trash');
  assert.equal(queued(db), 2, 'the moves back are queued in the same transaction as the undo');
  await waitFor('the moves back', () => queued(db) === 0 && imap.ids('Trash').length === 0);
  await waitFor('INBOX read again', () => opens(imap).at(-1) === 'EXAMINE INBOX' && imap.commands.at(-1) === 'IDLE');
  assert.deepEqual(imap.ids('INBOX').sort(), ['j1@example.net', 'r1@example.org', 'r2@example.org']);
  for (const id of ['r1@example.org', 'r2@example.org']) {
    assert.deepEqual(where(db, id), { folder_path: 'INBOX', uidvalidity: 11, uid: uidOf(imap, 'INBOX', id), moved_from: null });
  }
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM messages'), messagesBefore);
  assert.deepEqual(thread(db, robin), { status: 'inbox', unread: 0 });
  assert.deepEqual(w.arrivals, []);

  assert.ok(imap.commands.includes('UID MOVE'));
  for (const c of WRITES) assert.ok(!imap.commands.includes(c), `sent ${c}`);
  assert.deepEqual(selects(imap), ['SELECT INBOX', 'SELECT Trash'], 'only the folders moved from are opened read-write');
  assert.deepEqual(account(db), { sync_state: 'ok', sync_error: null, archive_path: 'Archive', trash_path: 'Trash' });
});

test('Bin of a Done thread moves its mail from the Archive to the Trash, and undo puts it back in the Archive, then in INBOX', async (t) => {
  const w = await world(t, { mail: twoThreads });
  const { db, imap } = w;
  const robin = threadOf(db, 'r1@example.org');
  w.act(done(db, 'r1@example.org'));
  await waitFor('archived', () => queued(db) === 0 && imap.ids('Archive').length === 2);

  w.act(bin(db, 'r1@example.org'));
  assert.equal(queued(db), 2);
  await waitFor('from the Archive to the Trash', () => queued(db) === 0 && imap.ids('Trash').length === 2);
  assert.deepEqual(imap.ids('Archive'), []);
  for (const id of ['r1@example.org', 'r2@example.org']) {
    assert.deepEqual(where(db, id), { folder_path: 'Trash', uidvalidity: 55, uid: uidOf(imap, 'Trash', id), moved_from: 'INBOX' }, 'it still came from INBOX');
  }

  assert.equal(w.undo(), 'trash');
  await waitFor('back in the Archive', () => queued(db) === 0 && imap.ids('Archive').length === 2);
  assert.deepEqual(imap.ids('Trash'), []);
  assert.deepEqual(where(db, 'r1@example.org'), { folder_path: 'Archive', uidvalidity: 44, uid: uidOf(imap, 'Archive', 'r1@example.org'), moved_from: 'INBOX' });
  assert.equal(thread(db, robin).status, 'done');

  assert.equal(w.undo(), 'done');
  await waitFor('back in INBOX', () => queued(db) === 0 && imap.ids('Archive').length === 0);
  assert.deepEqual(imap.ids('INBOX').sort(), ['j1@example.net', 'r1@example.org', 'r2@example.org']);
  assert.deepEqual(where(db, 'r2@example.org'), { folder_path: 'INBOX', uidvalidity: 11, uid: uidOf(imap, 'INBOX', 'r2@example.org'), moved_from: null });
  assert.deepEqual(thread(db, robin), { status: 'inbox', unread: 0 });
  assert.equal(account(db).sync_state, 'ok');
});

test('Bin to Done moves the binned mail from the Trash to the Archive, and undo of that Done puts it back in the Trash', async (t) => {
  const w = await world(t, { mail: twoThreads });
  const { db, imap } = w;
  w.act(bin(db, 'j1@example.net'));
  await waitFor('binned', () => queued(db) === 0 && imap.ids('Trash').length === 1);

  w.act(done(db, 'j1@example.net'));
  await waitFor('archived', () => queued(db) === 0 && imap.ids('Archive').length === 1);
  assert.deepEqual(imap.ids('Trash'), []);
  assert.deepEqual(where(db, 'j1@example.net'), { folder_path: 'Archive', uidvalidity: 44, uid: uidOf(imap, 'Archive', 'j1@example.net'), moved_from: 'INBOX' });
  assert.equal(thread(db, threadOf(db, 'j1@example.net')).status, 'done');

  w.undo();
  await waitFor('back in the Trash', () => queued(db) === 0 && imap.ids('Trash').length === 1);
  assert.deepEqual(imap.ids('Archive'), []);
  assert.equal(where(db, 'j1@example.net').moved_from, 'INBOX');
  assert.equal(thread(db, threadOf(db, 'j1@example.net')).status, 'trash');
});

test('taking a thread out of Bin by an action, not undo, moves its mail back to INBOX', async (t) => {
  const w = await world(t, { mail: twoThreads });
  const { db, imap } = w;
  db.prepare("INSERT INTO buckets (id, user_id, account_id, name, position, created_at, hue) VALUES ('b1', 'u1', 'a1', 'Later', 0, 0, 250)").run();
  const jo = threadOf(db, 'j1@example.net');

  // Found again through search and brought back to new mail.
  w.act(bin(db, 'j1@example.net'));
  await waitFor('binned', () => queued(db) === 0 && imap.ids('Trash').length === 1);
  w.act({ type: 'untriage', threadId: jo });
  assert.equal(queued(db), 1);
  await waitFor('back in INBOX', () => queued(db) === 0 && imap.ids('Trash').length === 0);
  assert.deepEqual(where(db, 'j1@example.net'), { folder_path: 'INBOX', uidvalidity: 11, uid: uidOf(imap, 'INBOX', 'j1@example.net'), moved_from: null });
  assert.equal(thread(db, jo).status, 'inbox');

  // Or filed in a bucket.
  w.act(bin(db, 'j1@example.net'));
  await waitFor('binned again', () => queued(db) === 0 && imap.ids('Trash').length === 1);
  w.act({ type: 'triage', threadId: jo, bucketId: 'b1', due: null });
  await waitFor('back in INBOX again', () => queued(db) === 0 && imap.ids('Trash').length === 0);
  assert.deepEqual(imap.ids('INBOX'), ['r1@example.org', 'r2@example.org', 'j1@example.net']);
  assert.deepEqual(where(db, 'j1@example.net'), { folder_path: 'INBOX', uidvalidity: 11, uid: uidOf(imap, 'INBOX', 'j1@example.net'), moved_from: null });
  assert.equal(thread(db, jo).status, 'bucket');
  assert.equal(account(db).sync_state, 'ok');
});

test('a reply to a binned thread brings it back to new mail, and its binned mail back out of the Trash', async (t) => {
  const w = await world(t, { mail: twoThreads });
  const { db, imap } = w;
  const jo = threadOf(db, 'j1@example.net');
  w.act(bin(db, 'j1@example.net'));
  await waitFor('binned', () => queued(db) === 0 && imap.ids('Trash').length === 1);

  // Owner's call (2026-12-01): otherwise the reply would show on their phone but not in reemail.
  imap.add('INBOX', eml({ id: 'j2@example.net', from: JO, subject: 'Re: Lunch?', inReplyTo: 'j1@example.net', date: new Date() }));
  await waitFor('the reply', () => count(db, "SELECT COUNT(*) AS n FROM messages WHERE message_id = 'j2@example.net'") === 1);
  assert.equal(threadOf(db, 'j2@example.net'), jo);
  assert.deepEqual(thread(db, jo), { status: 'inbox', unread: 1 });
  await waitFor('the binned mail back in INBOX', () => queued(db) === 0 && imap.ids('Trash').length === 0);
  assert.deepEqual(imap.ids('INBOX').sort(), ['j1@example.net', 'j2@example.net', 'r1@example.org', 'r2@example.org']);
  assert.deepEqual(where(db, 'j1@example.net'), { folder_path: 'INBOX', uidvalidity: 11, uid: uidOf(imap, 'INBOX', 'j1@example.net'), moved_from: null });
  assert.equal(account(db).sync_state, 'ok');
});

test('with no Trash folder the account says so and the moves wait until there is one', async (t) => {
  const w = await world(t, { trash: 'none', mail: twoThreads });
  const { db, imap } = w;
  assert.equal(account(db).trash_path, null);
  w.act(bin(db, 'j1@example.net'));
  await waitFor('the account error', () => account(db).sync_error === NO_TRASH);
  assert.equal(account(db).sync_state, 'error');
  const move = db.prepare('SELECT attempts, last_error FROM mail_changes').get() as { attempts: number; last_error: string };
  assert.ok(move.attempts >= 1);
  assert.equal(move.last_error, NO_TRASH);
  assert.deepEqual(imap.ids('INBOX'), ['r1@example.org', 'r2@example.org', 'j1@example.net']);
  assert.ok(!imap.commands.includes('SELECT') && !imap.commands.includes('UID MOVE'));
  assert.ok(!imap.commands.includes('CREATE'), 'reemail never makes one');

  // Someone makes one in another mail client: reemail finds it on the next try and the error clears.
  imap.addBox('Deleted Items', 66);
  w.engine.changesQueued('a1');
  await waitFor('the move', () => queued(db) === 0 && imap.ids('Deleted Items').length === 1);
  await waitFor('the error cleared', () => account(db).sync_state === 'ok');
  assert.deepEqual(account(db), { sync_state: 'ok', sync_error: null, archive_path: 'Archive', trash_path: 'Deleted Items' });
  assert.deepEqual(where(db, 'j1@example.net'), { folder_path: 'Deleted Items', uidvalidity: 66, uid: uidOf(imap, 'Deleted Items', 'j1@example.net'), moved_from: 'INBOX' });
});

test('with neither MOVE nor UIDPLUS, Bin is refused before anything is sent too', async (t) => {
  const w = await world(t, { caps: ['IMAP4rev1', 'IDLE'], mail: twoThreads });
  const { db, imap } = w;
  w.act(bin(db, 'j1@example.net'));
  await waitFor('the account error', () => account(db).sync_error === NO_SAFE_MOVE);
  assert.equal(queued(db), 1);
  for (const c of ['SELECT', 'UID MOVE', ...WRITES]) assert.ok(!imap.commands.includes(c), `sent ${c}`);
  assert.deepEqual(imap.ids('Trash'), []);
});

test('a refused move to the Trash shows on the account, and is made on a later try', async (t) => {
  const w = await world(t, { mail: twoThreads });
  const { db, imap } = w;
  imap.refuseMoves = '[OVERQUOTA] Mailbox is full';
  w.act(bin(db, 'r1@example.org'));
  await waitFor('the account error', () => account(db).sync_state === 'error');
  assert.equal(account(db).sync_error, '2 emails could not be moved to the trash: The IMAP server 127.0.0.1 reported a problem: Mailbox is full');
  imap.refuseMoves = null;
  w.engine.changesQueued('a1');
  await waitFor('the moves and the error cleared', () => queued(db) === 0 && account(db).sync_state === 'ok' && imap.ids('Trash').length === 2);
  assert.equal(account(db).sync_error, null);
});

test('a move taken back before it is made is dropped, for Bin, Bin of a Done thread, and Bin then back to new mail', async (t) => {
  const w = await world(t, { mail: twoThreads });
  const { db, imap } = w;
  await w.engine.stop();
  const robin = threadOf(db, 'r1@example.org');
  const movedFrom = () => count(db, 'SELECT COUNT(*) AS n FROM messages WHERE moved_from IS NOT NULL');

  w.act(bin(db, 'r1@example.org'));
  assert.equal(queued(db), 2);
  w.undo();
  assert.equal(queued(db), 0);
  assert.equal(movedFrom(), 0);

  w.act(done(db, 'r1@example.org'));
  w.act(bin(db, 'r1@example.org'));
  assert.equal(queued(db), 4, 'to the Archive, then from there to the Trash');
  w.undo();
  assert.equal(queued(db), 2, 'the moves to the Trash were dropped');
  assert.equal(movedFrom(), 2);
  w.undo();
  assert.equal(queued(db), 0);
  assert.equal(movedFrom(), 0);

  w.act(bin(db, 'j1@example.net'));
  w.act({ type: 'untriage', threadId: threadOf(db, 'j1@example.net') });
  assert.equal(queued(db), 0);
  assert.equal(movedFrom(), 0);

  await w.restart();
  await waitFor('in sync', () => account(db).sync_state === 'ok' && imap.commands.at(-1) === 'IDLE');
  assert.ok(!imap.commands.includes('SELECT') && !imap.commands.includes('UID MOVE'));
  assert.deepEqual(imap.ids('Archive'), []);
  assert.deepEqual(imap.ids('Trash'), []);
  assert.deepEqual(thread(db, robin), { status: 'inbox', unread: 0 });
});

test('the Trash folder is the one flagged \\Trash, else one with a common name, and never a nested or unselectable one', () => {
  const folder = (path: string, extra: Partial<ListResponse> = {}) =>
    ({ path, parent: path.split('/').slice(0, -1), flags: new Set<string>(), ...extra }) as unknown as ListResponse;
  assert.equal(trashFolderOrNull([folder('INBOX'), folder('Trash'), folder('Rubbish', { specialUse: '\\Trash', specialUseSource: 'extension' })]), 'Rubbish');
  assert.equal(trashFolderOrNull([folder('INBOX'), folder('trash')]), 'trash');
  assert.equal(trashFolderOrNull([folder('INBOX'), folder('Deleted Items')]), 'Deleted Items');
  assert.equal(trashFolderOrNull([folder('INBOX'), folder('Deleted Messages')]), 'Deleted Messages');
  assert.equal(trashFolderOrNull([folder('INBOX'), folder('Bin')]), 'Bin');
  assert.equal(trashFolderOrNull([folder('INBOX'), folder('INBOX.Trash')]), 'INBOX.Trash');
  assert.equal(trashFolderOrNull([folder('INBOX'), folder('INBOX/Trash')]), 'INBOX/Trash');
  assert.equal(trashFolderOrNull([folder('Deleted Messages'), folder('Trash')]), 'Trash', 'Trash comes first');
  assert.equal(trashFolderOrNull([folder('INBOX'), folder('Projects/Trash'), folder('Papierkorb', { specialUse: '\\Trash', specialUseSource: 'name' })]), null);
  assert.equal(trashFolderOrNull([folder('Trash', { flags: new Set(['\\Noselect']) })]), null);
});
