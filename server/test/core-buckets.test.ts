// Buckets: each belongs to one mail account, nobody starts with any; add, rename, move and delete, as undoable steps
// in the app and through the REST API for agents.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BucketView, ServerEvent } from '../src/types.ts';
import { call, makeApp, owner, row, seedAccount, seedThread } from './core-helpers.ts';

async function setup() {
  const t = await makeApp();
  const { cookie, userId } = await owner(t);
  const work = seedAccount(t, userId, 'work@example.test');
  const home = seedAccount(t, userId, 'home@example.test');
  t.db.prepare('UPDATE mail_accounts SET position = 1 WHERE id = ?').run(home);
  const post = (payload: object) => call(t, cookie, 'POST', '/api/actions', payload);
  const act = async (label: string, ...actions: object[]) => {
    const res = await post({ label, place: { screen: 'buckets' }, actions });
    assert.equal(res.statusCode, 200, res.body);
    return res.json().events as ServerEvent[];
  };
  const undo = async () => {
    const res = await call(t, cookie, 'POST', '/api/undo');
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as { undone: string; events: ServerEvent[] };
  };
  const redo = async () => {
    const res = await call(t, cookie, 'POST', '/api/redo');
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as { redone: string; events: ServerEvent[] };
  };
  const list = async (): Promise<BucketView[]> => (await call(t, cookie, 'GET', '/api/state')).json().buckets;
  const names = async (accountId: string) => (await list()).filter((b) => b.accountId === accountId).map((b) => `${b.position}:${b.name}`);
  return { t, cookie, userId, work, home, post, act, undo, redo, list, names };
}

test('each account has its own buckets, numbered 0..n-1 within it', async () => {
  const { work, home, act, list, names } = await setup();
  assert.deepEqual(await list(), [], 'nobody starts with any');
  const events = await act('New buckets', { type: 'addBucket', id: 'bucket-w-reply', accountId: work, name: 'Reply' },
    { type: 'addBucket', id: 'bucket-h-garden', accountId: home, name: '  Garden ' }, { type: 'addBucket', id: 'bucket-w-money', accountId: work, name: 'Money' });
  assert.deepEqual(await names(work), ['0:Reply', '1:Money']);
  assert.deepEqual(await names(home), ['0:Garden']);
  assert.deepEqual(await list(), [
    { id: 'bucket-w-reply', accountId: work, name: 'Reply', position: 0, hue: 250, onEverythingHome: false },
    { id: 'bucket-w-money', accountId: work, name: 'Money', position: 1, hue: 340, onEverythingHome: false },
    { id: 'bucket-h-garden', accountId: home, name: 'Garden', position: 0, hue: 70, onEverythingHome: false },
  ], 'account by account, in account order; none on the Everything home page to start with; each hue as far as it can be from those of the buckets made before it, in any account');
  assert.deepEqual((events.find((e) => e.type === 'buckets') as Extract<ServerEvent, { type: 'buckets' }>).buckets, await list());
});

test('triage refuses a bucket of another account', async () => {
  const { t, userId, work, home, post, act } = await setup();
  await act('New bucket', { type: 'addBucket', id: 'bucket-h-garden', accountId: home, name: 'Garden' });
  const threadId = seedThread(t, userId, work, 'Invoice 42');
  const res = await post({ label: 'Moved', place: {}, actions: [{ type: 'triage', threadId, bucketId: 'bucket-h-garden', due: null }] });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error, 'The bucket Garden belongs to another email account than this email, so it cannot go there.');
  assert.equal(row(t, 'threads', threadId)['status'], 'inbox');
  const other = await post({ label: 'x', place: {}, actions: [{ type: 'addBucket', id: 'bucket-nowhere', accountId: 'no-such-account', name: 'X' }] });
  assert.equal(other.statusCode, 404);
});

test('moving a bucket: the others shift, positions stay 0..n-1, one undo step', async () => {
  const { work, home, post, act, undo, redo, names } = await setup();
  await act('New buckets', ...['A', 'B', 'C', 'D'].map((name) => ({ type: 'addBucket', id: `bucket-w-${name}`, accountId: work, name })),
    { type: 'addBucket', id: 'bucket-h-x', accountId: home, name: 'X' });
  await act('Moved D first', { type: 'moveBucket', bucketId: 'bucket-w-D', position: 0 });
  assert.deepEqual(await names(work), ['0:D', '1:A', '2:B', '3:C']);
  await act('Moved D third', { type: 'moveBucket', bucketId: 'bucket-w-D', position: 2 });
  assert.deepEqual(await names(work), ['0:A', '1:B', '2:D', '3:C']);
  await act('Moved A last', { type: 'moveBucket', bucketId: 'bucket-w-A', position: 3 });
  assert.deepEqual(await names(work), ['0:B', '1:D', '2:C', '3:A']);
  assert.deepEqual(await names(home), ['0:X'], 'other accounts are left alone');
  assert.equal((await undo()).undone, 'Moved A last');
  assert.deepEqual(await names(work), ['0:A', '1:B', '2:D', '3:C']);
  await undo();
  await undo();
  assert.deepEqual(await names(work), ['0:A', '1:B', '2:C', '3:D']);
  await redo();
  assert.deepEqual(await names(work), ['0:D', '1:A', '2:B', '3:C']);

  const far = await post({ label: 'x', place: {}, actions: [{ type: 'moveBucket', bucketId: 'bucket-w-A', position: 4 }] });
  assert.equal(far.statusCode, 400);
  assert.equal(far.json().error, 'That account has 4 buckets, so the position must be from 0 to 3.');
});

test('deleting a bucket: its mail goes back to new mail, and undo brings the bucket and its mail back', async () => {
  const { t, userId, work, act, undo, redo, names } = await setup();
  await act('New buckets', ...['Reply', 'Do', 'Keep'].map((name) => ({ type: 'addBucket', id: `bucket-w-${name}`, accountId: work, name })));
  const waiting = seedThread(t, userId, work, 'Invoice 42');
  const later = seedThread(t, userId, work, 'Lunch?');
  const finished = seedThread(t, userId, work, 'Old receipt');
  const elsewhere = seedThread(t, userId, work, 'Keep me');
  await act('Sorted', { type: 'triage', threadId: waiting, bucketId: 'bucket-w-Do', due: '2026-12-04' },
    { type: 'triage', threadId: later, bucketId: 'bucket-w-Do', due: null }, { type: 'kick', threadId: later },
    { type: 'triage', threadId: finished, bucketId: 'bucket-w-Do', due: null }, { type: 'triage', threadId: elsewhere, bucketId: 'bucket-w-Keep', due: null });
  await act('Done', { type: 'done', threadId: finished });
  const cols = (id: string) => {
    const r = row(t, 'threads', id);
    return [r['status'], r['bucket_id'], r['due'], r['kicked_at'] === null ? null : 'kicked'];
  };
  const before = [waiting, later, finished, elsewhere].map(cols);
  assert.deepEqual(before, [['bucket', 'bucket-w-Do', '2026-12-04', null], ['bucket', 'bucket-w-Do', null, 'kicked'],
    ['done', 'bucket-w-Do', null, null], ['bucket', 'bucket-w-Keep', null, null]]);

  const events = await act('Deleted bucket Do', { type: 'deleteBucket', bucketId: 'bucket-w-Do' });
  assert.deepEqual([waiting, later, finished, elsewhere].map(cols), [['inbox', null, null, null], ['inbox', null, null, null],
    ['done', null, null, null], ['bucket', 'bucket-w-Keep', null, null]]);
  assert.deepEqual(await names(work), ['0:Reply', '1:Keep']);
  const threads = events.find((e) => e.type === 'threads') as Extract<ServerEvent, { type: 'threads' }>;
  assert.deepEqual(new Set(threads.threads.map((x) => x.id)), new Set([waiting, later]), 'its mail is new mail now');
  assert.deepEqual(threads.removedIds, [finished]);

  const undone = await undo();
  assert.equal(undone.undone, 'Deleted bucket Do');
  assert.deepEqual([waiting, later, finished, elsewhere].map(cols), before, 'every thread is as it was, the Done one too');
  assert.deepEqual(await names(work), ['0:Reply', '1:Do', '2:Keep'], 'back at its position');
  assert.ok(undone.events.some((e) => e.type === 'buckets'));

  await redo();
  assert.deepEqual([waiting, later, finished].map(cols), [['inbox', null, null, null], ['inbox', null, null, null], ['done', null, null, null]]);
  assert.deepEqual(await names(work), ['0:Reply', '1:Keep']);
  await undo();
  assert.deepEqual([waiting, later, finished, elsewhere].map(cols), before);
  // And the steps before it still undo cleanly onto the restored bucket.
  assert.equal((await undo()).undone, 'Done');
  assert.equal((await undo()).undone, 'Sorted');
  assert.deepEqual(cols(waiting), ['inbox', null, null, null]);
});

test('REST for agents: list (per account), add, rename and delete go through the same undoable actions', async () => {
  const { t, cookie, userId, work, home, list } = await setup();
  const added = await call(t, cookie, 'POST', '/api/buckets', { accountId: work, name: 'Tax' });
  assert.equal(added.statusCode, 200, added.body);
  const tax = added.json() as BucketView;
  assert.deepEqual({ ...tax, id: 'x' }, { id: 'x', accountId: work, name: 'Tax', position: 0, hue: 250, onEverythingHome: false });
  assert.equal((await call(t, cookie, 'POST', '/api/buckets', { name: 'No account' })).statusCode, 400);
  assert.equal((await call(t, cookie, 'POST', '/api/buckets', { accountId: 'not-mine', name: 'X' })).statusCode, 404);
  await call(t, cookie, 'POST', '/api/buckets', { accountId: home, name: 'Garden' });

  assert.deepEqual((await call(t, cookie, 'GET', `/api/buckets?accountId=${home}`)).json().map((b: BucketView) => b.name), ['Garden']);
  assert.equal((await call(t, cookie, 'GET', '/api/buckets')).json().length, 2);
  assert.equal((await call(t, cookie, 'GET', '/api/buckets?accountId=not-mine')).statusCode, 404);

  const renamed = await call(t, cookie, 'PATCH', `/api/buckets/${tax.id}`, { name: 'Taxes' });
  assert.equal(renamed.json().name, 'Taxes');
  assert.equal((await call(t, cookie, 'GET', '/api/state')).json().undoLabel, 'Renamed bucket Tax to Taxes');

  const threadId = seedThread(t, userId, work, 'Tax return');
  const filed = await call(t, cookie, 'POST', '/api/actions', { label: 'Moved', place: {}, actions: [{ type: 'triage', threadId, bucketId: tax.id, due: null }] });
  assert.equal(filed.statusCode, 200);
  const status = (await call(t, cookie, 'GET', '/api/status')).json();
  assert.deepEqual(status.counts.buckets.map((b: { accountId: string; name: string; count: number }) => [b.accountId, b.name, b.count]),
    [[work, 'Taxes', 1], [home, 'Garden', 0]]);
  assert.equal(status.counts.newMail, 0, 'a filed thread is not new mail');
  // A reply into the filed thread (the mail engine marks it unread and leaves it in its bucket) makes it new mail
  // again, while it stays in its bucket.
  t.db.prepare('UPDATE threads SET unread = 1 WHERE id = ?').run(threadId);
  const replied = (await call(t, cookie, 'GET', '/api/status')).json();
  assert.equal(replied.counts.newMail, 1);
  assert.equal(replied.counts.buckets[0].count, 1);
  t.db.prepare('UPDATE threads SET unread = 0 WHERE id = ?').run(threadId);

  const deleted = await call(t, cookie, 'DELETE', `/api/buckets/${tax.id}`);
  assert.equal(deleted.statusCode, 200);
  assert.equal(row(t, 'threads', threadId)['status'], 'inbox');
  assert.deepEqual((await list()).map((b) => b.name), ['Garden']);
  assert.equal((await call(t, cookie, 'DELETE', `/api/buckets/${tax.id}`)).statusCode, 404);
  const undone = await call(t, cookie, 'POST', '/api/undo');
  assert.equal(undone.json().undone, 'Deleted bucket Taxes');
  assert.equal(row(t, 'threads', threadId)['bucket_id'], tax.id);
});

test('another user\'s buckets cannot be touched', async () => {
  const { t, work, act } = await setup();
  await act('New bucket', { type: 'addBucket', id: 'bucket-w-reply', accountId: work, name: 'Reply' });
  t.db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('other-user', 'o@example.test', 'O', 'x', 0)").run();
  const { applyActions } = await import('../src/state/actions.ts');
  for (const a of [{ type: 'deleteBucket', bucketId: 'bucket-w-reply' }, { type: 'moveBucket', bucketId: 'bucket-w-reply', position: 0 },
    { type: 'renameBucket', bucketId: 'bucket-w-reply', name: 'Mine' }, { type: 'addBucket', id: 'bucket-o-1', accountId: work, name: 'Mine' },
    { type: 'setOnEverythingHome', bucketId: 'bucket-w-reply', on: true }] as const) {
    assert.throws(() => applyActions(t.db, t.ctx.hub, t.ctx.engine, 'other-user', 'x', {}, [a]), /There is no (bucket|mail account)/);
  }
  assert.equal(row(t, 'buckets', 'bucket-w-reply')['name'], 'Reply');
  assert.equal(row(t, 'buckets', 'bucket-w-reply')['on_everything_home'], 0);
});

test('the Everything home page: a bucket is put on it and taken off it as an undoable step, and the app gets a real boolean', async () => {
  const { work, home, act, undo, redo, list } = await setup();
  await act('New buckets', { type: 'addBucket', id: 'bucket-w-reply', accountId: work, name: 'Reply' },
    { type: 'addBucket', id: 'bucket-h-garden', accountId: home, name: 'Garden' });
  const onHome = async () => (await list()).filter((b) => b.onEverythingHome).map((b) => b.name);
  assert.deepEqual(await onHome(), []);

  const events = await act('Put Garden on the Everything home page', { type: 'setOnEverythingHome', bucketId: 'bucket-h-garden', on: true });
  const sent = (events.find((e) => e.type === 'buckets') as Extract<ServerEvent, { type: 'buckets' }>).buckets;
  assert.equal(sent.find((b) => b.id === 'bucket-h-garden')!.onEverythingHome, true, 'the event the app applies says true, not 1');
  assert.equal(sent.find((b) => b.id === 'bucket-w-reply')!.onEverythingHome, false);
  assert.deepEqual(await onHome(), ['Garden']);

  assert.equal((await undo()).undone, 'Put Garden on the Everything home page');
  assert.deepEqual(await onHome(), []);
  await redo();
  assert.deepEqual(await onHome(), ['Garden']);

  // Asking for what is already so changes nothing and makes no step: undo still takes back the step before.
  assert.equal((await act('Nothing', { type: 'setOnEverythingHome', bucketId: 'bucket-h-garden', on: true })).some((e) => e.type === 'buckets'), false);
  await act('Took Garden off the Everything home page', { type: 'setOnEverythingHome', bucketId: 'bucket-h-garden', on: false });
  assert.deepEqual(await onHome(), []);
  assert.equal((await undo()).undone, 'Took Garden off the Everything home page');
  assert.deepEqual(await onHome(), ['Garden']);

  // A bucket made and put on it in one step (as the app does when the bucket is made from Everything) goes with one undo.
  await act('New bucket: Money', { type: 'addBucket', id: 'bucket-w-money', accountId: work, name: 'Money' },
    { type: 'setOnEverythingHome', bucketId: 'bucket-w-money', on: true });
  assert.deepEqual(await onHome(), ['Money', 'Garden']);
  assert.equal((await undo()).undone, 'New bucket: Money');
  assert.deepEqual((await list()).map((b) => b.name), ['Reply', 'Garden']);
});

test('a bucket cannot exist without an account', async () => {
  const { t, userId, work, act } = await setup();
  await act('New bucket', { type: 'addBucket', id: 'bucket-w-reply', accountId: work, name: 'Reply' });
  assert.throws(() => t.db.prepare("INSERT INTO buckets (id, user_id, name, position, created_at, hue) VALUES ('b-x', ?, 'X', 0, 0, 250)").run(userId), /account_id is required/);
  assert.throws(() => t.db.prepare("UPDATE buckets SET account_id = NULL WHERE id = 'bucket-w-reply'").run(), /account_id is required/);
});

test('hues: a new bucket takes the widest gap left on the wheel, and keeps its hue through delete, undo and redo', async () => {
  const { t, work, home, act, undo, redo, list } = await setup();
  const hueOf = async (id: string) => (await list()).find((b) => b.id === id)!.hue;
  await act('New buckets', { type: 'addBucket', id: 'bucket-1', accountId: work, name: 'One' }, { type: 'addBucket', id: 'bucket-2', accountId: home, name: 'Two' },
    { type: 'addBucket', id: 'bucket-3', accountId: work, name: 'Three' }, { type: 'addBucket', id: 'bucket-4', accountId: home, name: 'Four' });
  assert.deepEqual((await list()).map((b) => b.hue).sort((a, b) => a - b), [70, 160, 250, 340], 'four buckets, a quarter of the wheel apart');
  await act('Deleted', { type: 'deleteBucket', bucketId: 'bucket-3' });
  await undo();
  assert.equal(await hueOf('bucket-3'), 340, 'undo brings the bucket back with its own hue');
  await redo();
  await act('New bucket', { type: 'addBucket', id: 'bucket-5', accountId: home, name: 'Five' });
  assert.equal(await hueOf('bucket-5'), 340, 'the gap a deleted bucket left is the widest, so the next bucket takes it');
  await act('New bucket', { type: 'addBucket', id: 'bucket-6', accountId: work, name: 'Six' });
  assert.equal(await hueOf('bucket-6'), 295, 'then halfway into the next widest gap');
  assert.throws(() => t.db.prepare("UPDATE buckets SET hue = NULL WHERE id = 'bucket-1'").run(), /hue is required/);
  assert.throws(() => t.db.prepare("UPDATE buckets SET hue = 360 WHERE id = 'bucket-1'").run(), /CHECK constraint failed/);
});
