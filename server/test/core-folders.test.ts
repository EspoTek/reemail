// The REST routes for an account's other folders and for Check spam, with the fake engine (no mail server).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, makeApp, owner, seedAccount, seedThread } from './core-helpers.ts';

test('folders: listed from the server with whether each is on; switching one on or off tells the engine; offline is a 503', async () => {
  const t = await makeApp();
  const { cookie, userId } = await owner(t);
  const accountId = seedAccount(t, userId);

  assert.equal((await call(t, cookie, 'GET', `/api/accounts/${accountId}/folders`)).statusCode, 503);

  t.engine.folders = [{ path: 'INBOX.Orders', label: 'Orders' }, { path: 'INBOX.Receipts', label: 'Receipts' }];
  let res = await call(t, cookie, 'PUT', `/api/accounts/${accountId}/folders`, { path: 'INBOX.Orders', on: true });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().folders, [{ path: 'INBOX.Orders', label: 'Orders', on: true }, { path: 'INBOX.Receipts', label: 'Receipts', on: false }]);
  assert.ok(t.engine.calls.includes(`folders:${accountId}`));

  res = await call(t, cookie, 'PUT', `/api/accounts/${accountId}/folders`, { path: 'INBOX.Nope', on: true });
  assert.equal(res.statusCode, 400);

  t.db.prepare("INSERT INTO folder_sync (account_id, path, role, uidvalidity, last_uid) VALUES (?, 'INBOX.Orders', 'folder', 1, 5)").run(accountId);
  res = await call(t, cookie, 'PUT', `/api/accounts/${accountId}/folders`, { path: 'INBOX.Orders', on: false });
  assert.deepEqual(res.json().folders.map((f: { on: boolean }) => f.on), [false, false]);
  assert.equal((t.db.prepare('SELECT COUNT(*) AS n FROM folder_sync').get() as { n: number }).n, 0, 'switched on again, it is read from the start');

  const other = await call(t, cookie, 'GET', '/api/accounts/nope/folders');
  assert.equal(other.statusCode, 404);
});

test('spam: Check spam lists the account\'s spam threads, and says when the server has no spam folder', async () => {
  const t = await makeApp();
  const { cookie, userId } = await owner(t);
  const accountId = seedAccount(t, userId);
  let res = await call(t, cookie, 'GET', `/api/accounts/${accountId}/spam`);
  assert.deepEqual(res.json(), { junkPath: null, threads: [] });

  t.db.prepare("UPDATE mail_accounts SET junk_path = 'Junk' WHERE id = ?").run(accountId);
  const spam = seedThread(t, userId, accountId, 'You won');
  t.db.prepare("UPDATE threads SET status = 'spam' WHERE id = ?").run(spam);
  seedThread(t, userId, accountId, 'Lunch?');
  res = await call(t, cookie, 'GET', `/api/accounts/${accountId}/spam`);
  assert.equal(res.json().junkPath, 'Junk');
  assert.deepEqual(res.json().threads.map((x: { subject: string; status: string }) => [x.subject, x.status]), [['You won', 'spam']]);

  const state = (await call(t, cookie, 'GET', '/api/state')).json();
  assert.deepEqual(state.threads.map((x: { subject: string }) => x.subject), ['Lunch?'], 'spam is not in the app\'s new mail');

  res = await call(t, cookie, 'POST', '/api/actions', { label: 'Not spam', place: {}, actions: [{ type: 'notSpam', threadId: spam }] });
  assert.equal(res.statusCode, 200);
  assert.equal((t.db.prepare('SELECT status FROM threads WHERE id = ?').get(spam) as { status: string }).status, 'inbox');
  res = await call(t, cookie, 'POST', '/api/actions', { label: 'Not spam', place: {}, actions: [{ type: 'notSpam', threadId: spam }] });
  assert.equal(res.statusCode, 400);
});
