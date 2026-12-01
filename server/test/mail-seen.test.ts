// Mail read in reemail is marked read (\Seen) on the mail server, end to end against the fake IMAP server on 127.0.0.1
// (see mail-changes-world.ts): on opening and on sorting, queued before a move made in the same step, set wherever the
// mail is by then, and a message no longer there is not an error. Every person and address here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FakeImap } from './mail-fake-imap.ts';
import {
  DAY, JO, ROBIN, SAM, WRITES, account, bin, done, eml, fakeMessage, kinds, opens, queued, seenIn, selects, thread, threadOf,
  twoThreads, uidOf, waitFor, where, world,
} from './mail-changes-world.ts';

/** Robin's thread, unread on the server (two INBOX messages and your reply in Sent), and Jo's (one INBOX message), read or not. */
function unread(jo: 'read' | 'unread') {
  return (imap: FakeImap): void => {
    const now = Date.now();
    imap.add('INBOX', eml({ id: 'r1@example.org', from: ROBIN, subject: 'Shelf order', date: new Date(now - 3 * DAY) }));
    imap.add('Sent', eml({ id: 's1@example.com', from: SAM, to: ROBIN, subject: 'Re: Shelf order', inReplyTo: 'r1@example.org', date: new Date(now - 2 * DAY) }), { seen: true, date: new Date(now - 2 * DAY) });
    imap.add('INBOX', eml({ id: 'r2@example.org', from: ROBIN, subject: 'Re: Shelf order', inReplyTo: 's1@example.com', date: new Date(now - DAY) }));
    imap.add('INBOX', eml({ id: 'j1@example.net', from: JO, subject: 'Lunch?', date: new Date(now - DAY) }), { seen: jo === 'read' });
  };
}

const stores = (imap: FakeImap, from = 0) => imap.lines.slice(from).filter(l => l.startsWith('UID STORE '));

test('opening an unread thread marks its mail from other people read on the server, and changes nothing else', async (t) => {
  const w = await world(t, { mail: unread('read') });
  const { db, imap } = w;
  const robin = threadOf(db, 'r1@example.org');
  assert.deepEqual(thread(db, robin), { status: 'inbox', unread: 1 });
  const yourReply = [...fakeMessage(imap, 'Sent', 's1@example.com').flags];

  w.open(robin);
  assert.deepEqual(kinds(db), ['seen', 'seen'], 'Robin\'s two emails, not your reply, in the same transaction as opening it');
  await waitFor('marked read', () => queued(db) === 0 && seenIn(imap, 'INBOX', 'r1@example.org') && seenIn(imap, 'INBOX', 'r2@example.org'));
  await waitFor('back on INBOX', () => opens(imap).at(-1) === 'EXAMINE INBOX');

  assert.deepEqual(stores(imap), [
    `UID STORE ${uidOf(imap, 'INBOX', 'r1@example.org')} +FLAGS (\\Seen)`,
    `UID STORE ${uidOf(imap, 'INBOX', 'r2@example.org')} +FLAGS (\\Seen)`,
  ]);
  for (const c of WRITES.filter(c => c !== 'UID STORE')) assert.ok(!imap.commands.includes(c), `sent ${c}`);
  assert.deepEqual(selects(imap), ['SELECT INBOX'], 'only the folder the mail is in is opened read-write');
  assert.deepEqual(imap.ids('INBOX'), ['r1@example.org', 'r2@example.org', 'j1@example.net'], 'nothing moved');
  assert.deepEqual([...fakeMessage(imap, 'Sent', 's1@example.com').flags], yourReply);
  assert.equal(account(db).sync_state, 'ok');

  // Opening it again, now read, sends nothing more.
  w.open(robin);
  assert.equal(queued(db), 0);
});

test('sorting an unread thread into a bucket marks it read on the server, and sorting a read one changes nothing there', async (t) => {
  const w = await world(t, { mail: unread('read') });
  const { db, imap } = w;
  db.prepare("INSERT INTO buckets (id, user_id, account_id, name, position, created_at, hue) VALUES ('b1', 'u1', 'a1', 'Later', 0, 0, 250)").run();
  w.act({ type: 'triage', threadId: threadOf(db, 'r1@example.org'), bucketId: 'b1', due: null });
  assert.deepEqual(kinds(db), ['seen', 'seen']);
  await waitFor('marked read', () => queued(db) === 0 && seenIn(imap, 'INBOX', 'r1@example.org') && seenIn(imap, 'INBOX', 'r2@example.org'));

  w.act({ type: 'triage', threadId: threadOf(db, 'j1@example.net'), bucketId: 'b1', due: null });
  assert.equal(queued(db), 0);
  assert.equal(stores(imap).length, 2);
});

test('Done and Bin of unread threads mark the mail read before moving it, in the same step', async (t) => {
  const w = await world(t, { mail: unread('unread') });
  const { db, imap } = w;
  await w.engine.stop();
  w.act(done(db, 'r1@example.org'), bin(db, 'j1@example.net'));
  assert.deepEqual(kinds(db), ['seen', 'seen', 'seen', 'move', 'move', 'move']);
  const from = imap.lines.length;

  await w.restart();
  await waitFor('read and moved', () => queued(db) === 0 && imap.ids('Archive').length === 2 && imap.ids('Trash').length === 1);
  const lines = imap.lines.slice(from);
  const lastStore = lines.findLastIndex(l => l.startsWith('UID STORE '));
  const firstMove = lines.findIndex(l => l.startsWith('UID MOVE '));
  assert.equal(stores(imap, from).length, 3);
  assert.ok(lastStore >= 0 && lastStore < firstMove, lines.join('\n'));
  assert.ok(seenIn(imap, 'Archive', 'r1@example.org') && seenIn(imap, 'Archive', 'r2@example.org') && seenIn(imap, 'Trash', 'j1@example.net'));
  assert.deepEqual(selects(imap), ['SELECT INBOX']);
  assert.equal(account(db).sync_state, 'ok');
});

test('mail is marked read wherever it is by then: after a move made earlier, and after a move queued before it', async (t) => {
  const w = await world(t, { mail: twoThreads });
  const { db, imap } = w;
  const robin = threadOf(db, 'r1@example.org');
  const jo = threadOf(db, 'j1@example.net');

  // Robin's thread was archived; then r1 was marked unread in another mail client, and a new reply arrived.
  w.act(done(db, 'r1@example.org'));
  await waitFor('archived', () => queued(db) === 0 && imap.ids('Archive').length === 2);
  fakeMessage(imap, 'Archive', 'r1@example.org').flags.delete('\\Seen');
  imap.add('INBOX', eml({ id: 'r3@example.org', from: ROBIN, subject: 'Re: Shelf order', inReplyTo: 'r2@example.org', date: new Date() }));
  await waitFor('the reply', () => thread(db, robin).unread === 1);
  w.open(robin);
  assert.deepEqual(kinds(db), ['seen', 'seen', 'seen']);
  await waitFor('marked read in the Archive and in INBOX', () => queued(db) === 0 && seenIn(imap, 'Archive', 'r1@example.org') && seenIn(imap, 'INBOX', 'r3@example.org'));
  assert.ok(selects(imap).includes('SELECT Archive'));

  // Jo's thread was binned; then j1 was marked unread in another mail client. Brought back to new mail and opened while
  // the engine is stopped: the \Seen for j1 waits behind its move.
  w.act(bin(db, 'j1@example.net'));
  await waitFor('binned', () => queued(db) === 0 && imap.ids('Trash').length === 1);
  fakeMessage(imap, 'Trash', 'j1@example.net').flags.delete('\\Seen');
  db.prepare('UPDATE threads SET unread = 1 WHERE id = ?').run(jo);
  await w.engine.stop();
  w.act({ type: 'untriage', threadId: jo });
  w.open(jo);
  assert.deepEqual(kinds(db), ['move', 'seen']);
  const from = imap.lines.length;

  await w.restart();
  await waitFor('moved back and marked read', () => queued(db) === 0 && imap.ids('Trash').length === 0 && seenIn(imap, 'INBOX', 'j1@example.net'));
  const lines = imap.lines.slice(from);
  const j1Store = lines.indexOf(`UID STORE ${uidOf(imap, 'INBOX', 'j1@example.net')} +FLAGS (\\Seen)`);
  assert.ok(lines.findIndex(l => l.startsWith('UID MOVE ')) < j1Store && j1Store >= 0, lines.join('\n'));
  assert.deepEqual(where(db, 'j1@example.net'), { folder_path: 'INBOX', uidvalidity: 11, uid: uidOf(imap, 'INBOX', 'j1@example.net'), moved_from: null });
  assert.equal(account(db).sync_state, 'ok');
});

test('a message no longer where reemail last saw it is left as it is, without an error', async (t) => {
  const w = await world(t, { mail: unread('read') });
  const { db, imap } = w;
  await w.engine.stop();
  w.open(threadOf(db, 'r1@example.org'));
  imap.remove('INBOX', uidOf(imap, 'INBOX', 'r1@example.org'));

  await w.restart();
  await waitFor('the queue empty', () => queued(db) === 0 && seenIn(imap, 'INBOX', 'r2@example.org'));
  await waitFor('in sync', () => account(db).sync_state === 'ok');
  assert.equal(account(db).sync_error, null);
  assert.ok(w.log.some(l => l.includes('a message to mark as read is no longer in INBOX; left as it is')), w.log.join('\n'));
  assert.equal(stores(imap).length, 1);
});

test('a refused flag change shows on the account, and is made on a later try', async (t) => {
  const w = await world(t, { mail: unread('read') });
  const { db, imap } = w;
  imap.refuseFlags = 'Flags cannot be changed right now';
  w.open(threadOf(db, 'r1@example.org'));
  await waitFor('the account error', () => account(db).sync_state === 'error');
  assert.equal(account(db).sync_error, '2 emails could not be marked as read on the mail server: The IMAP server 127.0.0.1 reported a problem: Flags cannot be changed right now');
  assert.equal(queued(db), 2);

  imap.refuseFlags = null;
  w.engine.changesQueued('a1');
  await waitFor('marked read and the error cleared', () => queued(db) === 0 && account(db).sync_state === 'ok');
  assert.ok(seenIn(imap, 'INBOX', 'r1@example.org') && seenIn(imap, 'INBOX', 'r2@example.org'));
  assert.equal(account(db).sync_error, null);
});

test('without MOVE or UIDPLUS mail is still marked read, since adding \\Seen never expunges anything', async (t) => {
  const w = await world(t, { caps: ['IMAP4rev1', 'IDLE'], mail: unread('read') });
  const { db, imap } = w;
  w.open(threadOf(db, 'r1@example.org'));
  await waitFor('marked read', () => queued(db) === 0 && seenIn(imap, 'INBOX', 'r1@example.org') && seenIn(imap, 'INBOX', 'r2@example.org'));
  for (const c of WRITES.filter(c => c !== 'UID STORE')) assert.ok(!imap.commands.includes(c), `sent ${c}`);
  assert.equal(account(db).sync_state, 'ok');
});
