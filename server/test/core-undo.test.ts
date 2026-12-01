// Undo and redo: two lists per user on the server, one mechanism (each move between them is recorded as a step).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerEvent } from '../src/types.ts';
import { call, makeApp, owner, row, seedAccount, seedThread } from './core-helpers.ts';

async function setup() {
  const t = await makeApp();
  const { cookie, userId } = await owner(t);
  const accountId = seedAccount(t, userId);
  const threadId = seedThread(t, userId, accountId, 'Invoice 42');
  const post = (url: string, payload?: object) => call(t, cookie, 'POST', url, payload);
  const act = async (label: string, place: object, ...actions: object[]) => {
    const res = await post('/api/actions', { label, place, actions });
    assert.equal(res.statusCode, 200, res.body);
    return res.json().events as ServerEvent[];
  };
  const undo = async () => {
    const res = await post('/api/undo');
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as { undone: string; place: object; events: ServerEvent[] };
  };
  const redo = async () => {
    const res = await post('/api/redo');
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as { redone: string; place: object; events: ServerEvent[] };
  };
  const labels = async () => {
    const s = (await call(t, cookie, 'GET', '/api/state')).json();
    return { undo: s.undoLabel, redo: s.redoLabel };
  };
  await act('New bucket Reply', { screen: 'buckets' }, { type: 'addBucket', id: 'bucket-reply-1', accountId, name: 'Reply' });
  return { t, cookie, userId, accountId, threadId, post, act, undo, redo, labels };
}

const status = (t: Awaited<ReturnType<typeof setup>>['t'], id: string) => row(t, 'threads', id)['status'];

test('undo and redo behave as in a text editor, and carry each step\'s label and place', async () => {
  const { t, threadId, post, act, undo, redo, labels } = await setup();
  await act('Moved Invoice 42 to Reply', { screen: 'sort', threadId }, { type: 'triage', threadId, bucketId: 'bucket-reply-1', due: null });
  await act('Kicked Invoice 42', { screen: 'list', bucketId: 'bucket-reply-1', threadId }, { type: 'kick', threadId });
  await act('Done: Invoice 42', { screen: 'read', threadId }, { type: 'done', threadId });
  assert.deepEqual(await labels(), { undo: 'Done: Invoice 42', redo: null });

  const u1 = await undo();
  assert.deepEqual([u1.undone, u1.place], ['Done: Invoice 42', { screen: 'read', threadId }]);
  assert.deepEqual(u1.events.at(-1), { type: 'undo', label: 'Kicked Invoice 42', redoLabel: 'Done: Invoice 42' });
  const threads = u1.events.find((e) => e.type === 'threads') as Extract<ServerEvent, { type: 'threads' }>;
  assert.equal(threads.threads[0]!.id, threadId, 'the answer carries the thread that changed');
  assert.equal(status(t, threadId), 'bucket');

  const u2 = await undo();
  assert.equal(u2.undone, 'Kicked Invoice 42');
  assert.equal(row(t, 'threads', threadId)['kicked_at'], null);
  assert.deepEqual(await labels(), { undo: 'Moved Invoice 42 to Reply', redo: 'Kicked Invoice 42' });

  const r1 = await redo();
  assert.deepEqual([r1.redone, r1.place], ['Kicked Invoice 42', { screen: 'list', bucketId: 'bucket-reply-1', threadId }]);
  assert.equal(typeof row(t, 'threads', threadId)['kicked_at'], 'number');
  assert.deepEqual(r1.events.at(-1), { type: 'undo', label: 'Kicked Invoice 42', redoLabel: 'Done: Invoice 42' });

  // Undo after redo takes back the step redo did.
  assert.equal((await undo()).undone, 'Kicked Invoice 42');
  assert.equal((await redo()).redone, 'Kicked Invoice 42');
  assert.equal((await redo()).redone, 'Done: Invoice 42');
  assert.equal(status(t, threadId), 'done');
  const none = await post('/api/redo');
  assert.equal(none.statusCode, 409);
  assert.equal(none.json().error, 'There is nothing to redo.');

  // A new action empties the redo list.
  await undo();
  assert.deepEqual(await labels(), { undo: 'Kicked Invoice 42', redo: 'Done: Invoice 42' });
  const events = await act('Due Friday', { screen: 'read', threadId }, { type: 'setDue', threadId, due: '2026-12-11' });
  assert.deepEqual(events.at(-1), { type: 'undo', label: 'Due Friday', redoLabel: null });
  assert.equal((await post('/api/redo')).statusCode, 409);

  // All the way back, then all the way forward again.
  for (const label of ['Due Friday', 'Kicked Invoice 42', 'Moved Invoice 42 to Reply', 'New bucket Reply']) assert.equal((await undo()).undone, label);
  const empty = await post('/api/undo');
  assert.equal(empty.statusCode, 409);
  assert.equal(empty.json().error, 'There is nothing to undo.');
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM buckets").get()!['n'], 0);
  for (const label of ['New bucket Reply', 'Moved Invoice 42 to Reply', 'Kicked Invoice 42', 'Due Friday']) assert.equal((await redo()).redone, label);
  const r = row(t, 'threads', threadId);
  assert.deepEqual([r['status'], r['bucket_id'], r['due'], typeof r['kicked_at']], ['bucket', 'bucket-reply-1', '2026-12-11', 'object'],
    'setDue lifted the kick again');
});

test('the place is required, must be an object, and at most 1 KB', async () => {
  const { post, threadId } = await setup();
  const kick = [{ type: 'kick', threadId }];
  assert.equal((await post('/api/actions', { label: 'Kicked', actions: kick })).statusCode, 400);
  assert.equal((await post('/api/actions', { label: 'Kicked', place: 'sort', actions: kick })).statusCode, 400);
  assert.equal((await post('/api/actions', { label: 'Kicked', place: ['sort'], actions: kick })).statusCode, 400);
  const big = await post('/api/actions', { label: 'Kicked', place: { note: 'x'.repeat(1100) }, actions: kick });
  assert.equal(big.statusCode, 400);
  assert.match(big.json().error, /1024 bytes/);
  const nested = { screen: 'list', bucketId: 'b1', threadId, scroll: { top: 120, ids: ['a', 'b'] }, flag: true, n: null };
  assert.equal((await post('/api/actions', { label: 'Kicked', place: nested, actions: kick })).statusCode, 200);
  assert.deepEqual((await post('/api/undo')).json().place, nested);
});

test('redo puts back only what still holds the value undo gave it, and records that for the next undo', async () => {
  const { t, threadId, act, undo, redo } = await setup();
  await act('Moved Invoice 42 to Reply', {}, { type: 'triage', threadId, bucketId: 'bucket-reply-1', due: '2026-12-04' });
  await undo();
  // Something other than a step changes the action date since (the way new mail changes a thread under undo).
  t.db.prepare("UPDATE threads SET due = '2027-01-01' WHERE id = ?").run(threadId);
  await redo();
  const r = row(t, 'threads', threadId);
  assert.deepEqual([r['status'], r['bucket_id'], r['due']], ['bucket', 'bucket-reply-1', '2027-01-01']);
  await undo();
  const back = row(t, 'threads', threadId);
  assert.deepEqual([back['status'], back['bucket_id'], back['due']], ['inbox', null, '2027-01-01'], 'the newer date is never the step\'s to take back');
});

test('a step whose every change has changed again since: it leaves the list and says nothing was put back', async () => {
  const { t, cookie, threadId, act, undo, labels } = await setup();
  await act('Kicked Invoice 42', {}, { type: 'kick', threadId });
  // Opening the thread lifts the kick (not a step), so undoing the kick has nothing left to do.
  assert.equal((await call(t, cookie, 'POST', `/api/threads/${threadId}/open`)).statusCode, 200);
  const res = await undo();
  assert.equal(res.undone, 'Kicked Invoice 42 (it had all changed since, so nothing was put back)');
  assert.deepEqual(await labels(), { undo: 'New bucket Reply', redo: null }, 'nothing to redo for a step that changed nothing');

  // Done, then new mail brings the thread back to new mail: undoing Done finds nothing of its own left.
  await act('Done: Invoice 42', {}, { type: 'done', threadId });
  t.db.prepare("UPDATE threads SET status = 'inbox', unread = 1 WHERE id = ?").run(threadId);   // new mail brings it back
  assert.equal((await undo()).undone, 'Done: Invoice 42 (it had all changed since, so nothing was put back)');
});

test('an action that changes nothing makes no step and leaves the redo list alone', async () => {
  const { t, threadId, act, undo, labels } = await setup();
  await act('Done: Invoice 42', {}, { type: 'done', threadId });
  await act('Kicked', {}, { type: 'kick', threadId });
  await undo();
  // Done again on a thread that is already Done (as from search), and a bucket moved to where it is.
  const events = await act('Done: Invoice 42 again', {}, { type: 'done', threadId }, { type: 'moveBucket', bucketId: 'bucket-reply-1', position: 0 });
  assert.deepEqual(events.at(-1), { type: 'undo', label: 'Done: Invoice 42', redoLabel: 'Kicked' });
  assert.deepEqual(await labels(), { undo: 'Done: Invoice 42', redo: 'Kicked' });
  assert.equal(status(t, threadId), 'done');
});

test('redo of a step whose undo has all changed since says nothing was done again', async () => {
  const { t, threadId, act, undo, redo, labels } = await setup();
  await act('Due Friday', {}, { type: 'setDue', threadId, due: '2026-12-11' });
  await undo();
  t.db.prepare("UPDATE threads SET due = '2027-02-02' WHERE id = ?").run(threadId);
  assert.equal((await redo()).redone, 'Due Friday (it had all changed since, so nothing was done again)');
  assert.deepEqual(await labels(), { undo: 'New bucket Reply', redo: null });
  assert.equal(row(t, 'threads', threadId)['due'], '2027-02-02');
});

test('two devices undoing at the same moment each take back a different step', async () => {
  const { t, cookie, threadId, act, labels } = await setup();
  const other = seedThread(t, row(t, 'threads', threadId)['user_id'] as string, row(t, 'threads', threadId)['account_id'] as string, 'Lunch?');
  await act('Done: Invoice 42', {}, { type: 'done', threadId });
  await act('Done: Lunch?', {}, { type: 'done', threadId: other });
  const [a, b] = await Promise.all([call(t, cookie, 'POST', '/api/undo'), call(t, cookie, 'POST', '/api/undo')]);
  assert.deepEqual([a.statusCode, b.statusCode], [200, 200]);
  assert.deepEqual(new Set([a.json().undone, b.json().undone]), new Set(['Done: Invoice 42', 'Done: Lunch?']));
  assert.deepEqual([status(t, threadId), status(t, other)], ['inbox', 'inbox']);
  assert.deepEqual(await labels(), { undo: 'New bucket Reply', redo: 'Done: Invoice 42' }, 'the redo list holds them in the order they were undone');
  const [c, d] = await Promise.all([call(t, cookie, 'POST', '/api/redo'), call(t, cookie, 'POST', '/api/redo')]);
  assert.deepEqual(new Set([c.json().redone, d.json().redone]), new Set(['Done: Invoice 42', 'Done: Lunch?']));
  assert.deepEqual([status(t, threadId), status(t, other)], ['done', 'done']);
});

test('a todo made from an email while getting rid of it: one step, undone and redone together, with the mail-server moves', async () => {
  const { t, accountId, threadId, act, undo, redo } = await setup();
  const moves = () => t.db.prepare("SELECT to_special FROM mail_changes WHERE kind = 'move' ORDER BY id").all().map((r) => r['to_special']);
  t.engine.calls.length = 0;
  const events = await act('Todo from Invoice 42', { screen: 'sort', threadId },
    { type: 'addTodo', id: 'todo-klaviyo-1', text: 'Delete Klaviyo account', due: '2026-12-08', threadId }, { type: 'done', threadId });
  assert.deepEqual(events.map((e) => e.type), ['todos', 'threads', 'undo']);
  assert.deepEqual((events[0] as Extract<ServerEvent, { type: 'todos' }>).todos.map((x) => [x.text, x.threadId, x.accountId]),
    [['Delete Klaviyo account', threadId, accountId]]);
  assert.equal(status(t, threadId), 'done');
  assert.deepEqual(moves(), ['archive'], 'Done queues its INBOX mail to move to Archive');
  assert.ok(t.engine.calls.includes(`changes:${accountId}`));

  const u = await undo();
  assert.equal(u.undone, 'Todo from Invoice 42');
  assert.equal(status(t, threadId), 'inbox');
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM todos').get()!['n'], 0);
  assert.deepEqual((u.events.find((e) => e.type === 'todos') as Extract<ServerEvent, { type: 'todos' }>).todos, []);

  t.engine.calls.length = 0;
  await redo();
  assert.equal(status(t, threadId), 'done');
  assert.equal(row(t, 'todos', 'todo-klaviyo-1')['text'], 'Delete Klaviyo account');
  assert.deepEqual(moves(), ['archive'], 'redo makes the same mail-server change as the first time');
  assert.ok(t.engine.calls.includes(`changes:${accountId}`));
});

test('removing a mail account clears both lists, so no step refers to rows that went with it', async () => {
  const { t, cookie, threadId, act, undo } = await setup();
  await act('Done: Invoice 42', {}, { type: 'done', threadId });
  await act('Kicked', {}, { type: 'kick', threadId });
  await undo();
  const accountId = row(t, 'threads', threadId)['account_id'] as string;
  assert.equal((await call(t, cookie, 'DELETE', `/api/accounts/${accountId}`)).statusCode, 200);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM history').get()!['n'], 0);
  assert.equal((await call(t, cookie, 'POST', '/api/undo')).statusCode, 409);
  assert.equal((await call(t, cookie, 'POST', '/api/redo')).statusCode, 409);
  const state = (await call(t, cookie, 'GET', '/api/state')).json();
  assert.deepEqual([state.undoLabel, state.redoLabel, state.buckets], [null, null, []], 'its buckets went with it');
});

test('each list keeps the latest 50 steps', async () => {
  const { t, cookie, threadId, act, undo, labels } = await setup();
  for (let i = 0; i < 55; i++) await act(`Due ${i}`, {}, { type: 'setDue', threadId, due: `2026-12-${String(10 + i % 2)}` });
  for (let i = 0; i < 50; i++) await undo();
  assert.equal((await call(t, cookie, 'POST', '/api/undo')).statusCode, 409, 'the oldest steps are gone');
  const count = (list: string) => t.db.prepare('SELECT COUNT(*) AS n FROM history WHERE list = ?').get(list)!['n'];
  assert.deepEqual([count('undo'), count('redo')], [0, 50]);
  assert.deepEqual(await labels(), { undo: null, redo: 'Due 5' });
});
