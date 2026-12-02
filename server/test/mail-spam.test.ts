// Spam and the folders the owner switches on, end to end against the fake IMAP server on 127.0.0.1 (see
// mail-changes-world.ts): mail in Junk is spam that only Check spam shows, Not spam moves it to INBOX and undo moves it
// back, spam the server empties out of Junk is forgotten, and a switched-on folder's mail is sorted like INBOX's while
// staying in its folder. Every person and address here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ListResponse } from 'imapflow';
import { junkFolderOrNull, switchableFolders } from '../src/mail/sync.ts';
import { activeThreads, spamThreads } from '../src/state/views.ts';
import {
  DAY, JO, ROBIN, WRITES, count, done, eml, kinds, queued, selects, thread, threadOf, uidOf, waitFor, where, world,
} from './mail-changes-world.ts';

const junkMail = (imap: import('./mail-fake-imap.ts').FakeImap) => {
  imap.addBox('Junk', 66, '\\HasNoChildren \\Junk');
  imap.add('Junk', eml({ id: 'win@prize.example', from: 'Prize Desk <win@prize.example>', subject: 'You won', date: new Date(Date.now() - DAY) }));
  imap.add('Junk', eml({ id: 'quote@example.org', from: ROBIN, subject: 'The quote you asked for', date: new Date(Date.now() - DAY) }), { seen: true });
  imap.add('INBOX', eml({ id: 'j1@example.net', from: JO, subject: 'Lunch?', date: new Date(Date.now() - DAY) }), { seen: true });
};

test('mail in Junk is spam: only Check spam shows it; Not spam moves it to INBOX as new mail, and undo moves it back', async (t) => {
  const w = await world(t, { mail: junkMail });
  const { db, imap } = w;
  await waitFor('Junk read', () => count(db, "SELECT COUNT(*) AS n FROM threads WHERE status = 'spam'") === 2);
  assert.equal((db.prepare("SELECT junk_path FROM mail_accounts WHERE id = 'a1'").get() as { junk_path: string }).junk_path, 'Junk');
  assert.deepEqual(activeThreads(db, 'u1').map(x => x.subject), ['Lunch?'], 'spam is not new mail');
  assert.deepEqual(spamThreads(db, 'u1', 'a1').map(x => [x.subject, x.unread]).sort(), [['The quote you asked for', false], ['You won', true]]);
  assert.deepEqual(w.arrivals, []);

  const quote = threadOf(db, 'quote@example.org');
  assert.throws(() => w.act(done(db, 'quote@example.org')), /in spam/);
  w.act({ type: 'notSpam', threadId: quote });
  assert.equal(thread(db, quote).status, 'inbox');
  assert.equal(queued(db), 1);
  await waitFor('the move out of Junk', () => queued(db) === 0 && imap.ids('INBOX').includes('quote@example.org'));
  assert.deepEqual(imap.ids('Junk'), ['win@prize.example']);
  assert.deepEqual(where(db, 'quote@example.org'), { folder_path: 'INBOX', uidvalidity: 11, uid: uidOf(imap, 'INBOX', 'quote@example.org'), moved_from: 'Junk' });
  assert.ok(activeThreads(db, 'u1').some(x => x.id === quote));

  assert.equal(w.undo(), 'notSpam');
  assert.equal(thread(db, quote).status, 'spam');
  await waitFor('the move back to Junk', () => queued(db) === 0 && imap.ids('Junk').includes('quote@example.org'));
  assert.deepEqual(imap.ids('INBOX'), ['j1@example.net']);
  assert.deepEqual(where(db, 'quote@example.org'), { folder_path: 'Junk', uidvalidity: 66, uid: uidOf(imap, 'Junk', 'quote@example.org'), moved_from: null });

  assert.ok(imap.commands.includes('UID MOVE'));
  for (const c of WRITES) assert.ok(!imap.commands.includes(c), `sent ${c}`);
  assert.deepEqual(selects(imap).sort(), ['SELECT INBOX', 'SELECT Junk'], 'only the folders moved from are opened read-write');
});

test('spam the server empties out of Junk leaves Check spam, with any undo step that names it', async (t) => {
  const w = await world(t, { mail: junkMail });
  const { db, imap } = w;
  await waitFor('Junk read', () => count(db, "SELECT COUNT(*) AS n FROM threads WHERE status = 'spam'") === 2);
  const win = threadOf(db, 'win@prize.example');
  w.act({ type: 'notSpam', threadId: win });
  w.undo();
  await waitFor('back in Junk', () => queued(db) === 0 && imap.ids('Junk').length === 2);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM history WHERE list = 'redo'"), 1);

  imap.remove('Junk', uidOf(imap, 'Junk', 'win@prize.example'));
  w.engine.foldersChanged('a1');
  await waitFor('the spam forgotten', () => count(db, "SELECT COUNT(*) AS n FROM threads WHERE status = 'spam'") === 1);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM threads WHERE id = ?', win), 0);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM history WHERE list = 'redo'"), 0, 'the redo of its Not spam went with it');
  assert.deepEqual(spamThreads(db, 'u1', 'a1').map(x => x.subject), ['The quote you asked for']);
});

test('a folder switched on is sorted like INBOX and its mail stays there; one gone from the server is switched off', async (t) => {
  const w = await world(t, {
    mail: (imap) => {
      imap.addBox('Orders', 77);
      imap.add('Orders', eml({ id: 'o1@shop.example', from: 'Sam Ortega <sam@example.com>', subject: 'New order #12', date: new Date(Date.now() - DAY) }));
    },
  });
  const { db, imap } = w;
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM messages'), 0, 'a folder is not read until it is switched on');
  assert.deepEqual(await w.engine.listFolders('a1'), [{ path: 'Archive', label: 'Archive' }, { path: 'Orders', label: 'Orders' }, { path: 'Trash', label: 'Trash' }]);

  db.prepare("INSERT INTO account_folders (account_id, path, created_at) VALUES ('a1', 'Orders', 0)").run();
  w.engine.foldersChanged('a1');
  await waitFor('Orders read', () => count(db, 'SELECT COUNT(*) AS n FROM messages') === 1);
  const order = threadOf(db, 'o1@shop.example');
  assert.deepEqual(thread(db, order), { status: 'inbox', unread: 1 }, 'new mail to sort, even from your own address');
  assert.equal((db.prepare("SELECT mine FROM messages WHERE message_id = 'o1@shop.example'").get() as { mine: number }).mine, 0);

  w.act(done(db, 'o1@shop.example'));
  assert.deepEqual(kinds(db), ['seen'], 'Done marks it read and leaves it in its folder');
  await waitFor('marked read', () => queued(db) === 0);
  assert.deepEqual(imap.ids('Orders'), ['o1@shop.example']);

  imap.boxes.delete('Orders');
  w.engine.foldersChanged('a1');
  await waitFor('switched off', () => count(db, 'SELECT COUNT(*) AS n FROM account_folders') === 0);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM folder_sync WHERE path = 'Orders'"), 0);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM messages'), 1, 'its mail already in reemail stays');
  assert.equal((db.prepare("SELECT sync_state FROM mail_accounts WHERE id = 'a1'").get() as { sync_state: string }).sync_state, 'ok');
});

const box = (path: string, specialUse?: string, delimiter = '/'): ListResponse =>
  ({ path, name: path.split(delimiter).at(-1)!, delimiter, parent: path.split(delimiter).slice(0, -1), flags: new Set(), specialUse, specialUseSource: specialUse ? 'extension' : undefined } as unknown as ListResponse);

test('the Junk folder is the one flagged \\Junk, else one with a common name; none is a documented outcome', () => {
  assert.equal(junkFolderOrNull([box('INBOX'), box('Bulk', '\\Junk'), box('Spam')]), 'Bulk');
  assert.equal(junkFolderOrNull([box('INBOX'), box('Junk E-mail')]), 'Junk E-mail');
  assert.equal(junkFolderOrNull([box('INBOX'), box('INBOX.spam', undefined, '.')]), 'INBOX.spam');
  assert.equal(junkFolderOrNull([box('INBOX'), box('Receipts')]), null);
});

test('the folders that can be switched on leave out INBOX, Sent, Junk, Drafts and All Mail, and drop a leading INBOX from labels', () => {
  const folders = [box('INBOX', undefined, '.'), box('INBOX.Sent', '\\Sent', '.'), box('INBOX.Junk', '\\Junk', '.'), box('INBOX.Drafts', '\\Drafts', '.'),
    box('INBOX.All', '\\All', '.'), box('INBOX.Orders', undefined, '.'), box('INBOX.Orders.Shopify', undefined, '.'), box('Archive', '\\Archive', '.')];
  assert.deepEqual(switchableFolders(folders, 'INBOX.Sent', 'INBOX.Junk'), [
    { path: 'Archive', label: 'Archive' }, { path: 'INBOX.Orders', label: 'Orders' }, { path: 'INBOX.Orders.Shopify', label: 'Orders / Shopify' },
  ]);
});
