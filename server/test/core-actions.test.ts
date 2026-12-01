import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerEvent, ThreadView } from '../src/types.ts';
import { call, makeApp, owner, row, seedAccount, seedMessage, seedThread } from './core-helpers.ts';

async function setup() {
  const t = await makeApp();
  const { cookie, userId } = await owner(t);
  const accountId = seedAccount(t, userId);
  const threadId = seedThread(t, userId, accountId);
  const reply = 'bucket-reply-1';
  const made = await call(t, cookie, 'POST', '/api/actions', { label: 'New bucket Reply', place: {}, actions: [{ type: 'addBucket', id: reply, accountId, name: 'Reply' }] });
  assert.equal(made.statusCode, 200, made.body);
  const act = async (label: string, ...actions: object[]) => {
    const res = await call(t, cookie, 'POST', '/api/actions', { label, place: { screen: 'test' }, actions });
    assert.equal(res.statusCode, 200, res.body);
    return res.json().events as ServerEvent[];
  };
  const undo = async () => {
    const res = await call(t, cookie, 'POST', '/api/undo');
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as { undone: string; events: ServerEvent[] };
  };
  return { t, cookie, userId, accountId, threadId, reply, act, undo };
}

const pick = (r: Record<string, unknown>, ...cols: string[]) => Object.fromEntries(cols.map((c) => [c, r[c]]));
const triageCols = ['status', 'bucket_id', 'due', 'kicked_at', 'unread'];

test('every thread action, and its undo', async () => {
  const { t, threadId, reply, act, undo } = await setup();
  const before = pick(row(t, 'threads', threadId), ...triageCols);
  assert.deepEqual(before, { status: 'inbox', bucket_id: null, due: null, kicked_at: null, unread: 1 });

  const events = await act('Moved to Reply', { type: 'triage', threadId, bucketId: reply, due: '2026-12-04' });
  assert.deepEqual(pick(row(t, 'threads', threadId), ...triageCols), { status: 'bucket', bucket_id: reply, due: '2026-12-04', kicked_at: null, unread: 0 });
  const threadsEvent = events.find((e) => e.type === 'threads') as Extract<ServerEvent, { type: 'threads' }>;
  assert.equal(threadsEvent.threads[0]!.bucketId, reply);
  assert.deepEqual(events.at(-1), { type: 'undo', label: 'Moved to Reply', redoLabel: null });

  await act('Kicked', { type: 'kick', threadId });
  assert.ok(typeof row(t, 'threads', threadId).kicked_at === 'number');
  await act('Due Friday', { type: 'setDue', threadId, due: '2026-12-11' });
  assert.deepEqual(pick(row(t, 'threads', threadId), 'due', 'kicked_at'), { due: '2026-12-11', kicked_at: null });
  const afterKick = await undo();
  assert.equal(afterKick.undone, 'Due Friday');
  assert.equal(row(t, 'threads', threadId).due, '2026-12-04');
  assert.ok(typeof row(t, 'threads', threadId).kicked_at === 'number', 'undoing setDue brings the kick back');
  assert.equal((await undo()).undone, 'Kicked');
  assert.equal(row(t, 'threads', threadId).kicked_at, null);

  const done = await act('Done', { type: 'done', threadId });
  assert.deepEqual(pick(row(t, 'threads', threadId), ...triageCols), { status: 'done', bucket_id: reply, due: null, kicked_at: null, unread: 0 });
  assert.deepEqual((done.find((e) => e.type === 'threads') as { removedIds: string[] }).removedIds, [threadId]);
  await undo();
  assert.deepEqual(pick(row(t, 'threads', threadId), 'status', 'due'), { status: 'bucket', due: '2026-12-04' });

  await act('Binned', { type: 'trash', threadId });
  assert.equal(row(t, 'threads', threadId).status, 'trash');
  await undo();

  await act('Back to new', { type: 'untriage', threadId });
  assert.deepEqual(pick(row(t, 'threads', threadId), 'status', 'bucket_id', 'due'), { status: 'inbox', bucket_id: null, due: null });
  await undo();
  assert.equal(row(t, 'threads', threadId).status, 'bucket');

  const back = await undo();
  assert.equal(back.undone, 'Moved to Reply');
  assert.deepEqual(pick(row(t, 'threads', threadId), ...triageCols), before);
  assert.deepEqual(back.events.at(-1), { type: 'undo', label: 'New bucket Reply', redoLabel: 'Moved to Reply' });
});

test('waits and buckets, and their undo', async () => {
  const { t, cookie, accountId, threadId, act, undo } = await setup();

  await act('Waiting on Kim', { type: 'addWaiting', id: 'wait-kim-0001', accountId, who: '  Kim ', email: null, note: 'Quote' });
  assert.deepEqual(pick(row(t, 'waits', 'wait-kim-0001'), 'who', 'email', 'note', 'acked', 'thread_id'), { who: 'Kim', email: null, note: 'Quote', acked: 0, thread_id: null });
  await undo();
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM waits').get()!.n, 0);

  await act('Waiting on Jules', { type: 'waitOnThread', id: 'wait-jules-01', threadId });
  assert.deepEqual(pick(row(t, 'waits', 'wait-jules-01'), 'who', 'email', 'note', 'account_id'),
    { who: 'Jules Vendor', email: 'jules@vendor.test', note: 'Invoice 42', account_id: accountId });

  // The mail engine records an arrival.
  t.db.prepare('UPDATE waits SET thread_id = ?, arrived_at = ? WHERE id = ?').run(threadId, Date.now(), 'wait-jules-01');
  const ack = await act('Got it', { type: 'ackArrival', waitId: 'wait-jules-01' });
  assert.equal(row(t, 'waits', 'wait-jules-01').acked, 1);
  assert.deepEqual((ack.find((e) => e.type === 'waits') as { waits: unknown[] }).waits, [], 'acknowledged waits leave the list');
  await undo();
  assert.equal(row(t, 'waits', 'wait-jules-01').acked, 0);

  const removed = await act('Stopped waiting on Jules', { type: 'removeWaiting', waitId: 'wait-jules-01' });
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM waits').get()!.n, 0);
  assert.ok(removed.some((e) => e.type === 'threads'), 'the thread the wait pointed at is re-sent');
  const restored = await undo();
  assert.deepEqual(pick(row(t, 'waits', 'wait-jules-01'), 'who', 'thread_id', 'acked'), { who: 'Jules Vendor', thread_id: threadId, acked: 0 });
  assert.equal((restored.events.find((e) => e.type === 'waits') as { waits: { id: string }[] }).waits[0]!.id, 'wait-jules-01');

  await act('New bucket Tax', { type: 'addBucket', id: 'bucket-tax-01', accountId, name: 'Tax' });
  assert.equal(row(t, 'buckets', 'bucket-tax-01').position, 1);
  await act('Renamed', { type: 'renameBucket', bucketId: 'bucket-tax-01', name: 'Taxes' });
  assert.equal(row(t, 'buckets', 'bucket-tax-01').name, 'Taxes');
  await undo();
  assert.equal(row(t, 'buckets', 'bucket-tax-01').name, 'Tax');
  await undo();
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM buckets WHERE id = 'bucket-tax-01'").get()!.n, 0);

  // Ids from the client must be new; rows must exist and be the user's.
  const dup = await call(t, cookie, 'POST', '/api/actions', { label: 'x', place: {}, actions: [{ type: 'addWaiting', id: 'wait-jules-01', accountId, who: 'A', email: null, note: '' }] });
  assert.equal(dup.statusCode, 409);
  const missing = await call(t, cookie, 'POST', '/api/actions', { label: 'x', place: {}, actions: [{ type: 'done', threadId: 'no-such-thread' }] });
  assert.equal(missing.statusCode, 404);
  assert.match(missing.json().error, /no-such-thread/);
  const badDate = await call(t, cookie, 'POST', '/api/actions', { label: 'x', place: {}, actions: [{ type: 'setDue', threadId, due: '2026-02-31' }] });
  assert.equal(badDate.statusCode, 400);
  const badShape = await call(t, cookie, 'POST', '/api/actions', { label: 'x', place: {}, actions: [{ type: 'triage', threadId }] });
  assert.equal(badShape.statusCode, 400);
});

test('a batch is one undo step, and a failing action rolls the whole batch back', async () => {
  const { t, cookie, threadId, act, undo } = await setup();
  await act('Waiting on Jules', { type: 'waitOnThread', id: 'wait-jules-02', threadId }, { type: 'done', threadId }, { type: 'kick', threadId });
  assert.equal(row(t, 'threads', threadId).status, 'done');
  assert.ok(typeof row(t, 'threads', threadId).kicked_at === 'number');
  assert.equal(row(t, 'waits', 'wait-jules-02').who, 'Jules Vendor');

  const { undone } = await undo();
  assert.equal(undone, 'Waiting on Jules');
  assert.deepEqual(pick(row(t, 'threads', threadId), ...triageCols), { status: 'inbox', bucket_id: null, due: null, kicked_at: null, unread: 1 });
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM waits').get()!.n, 0);
  assert.equal((await undo()).undone, 'New bucket Reply');
  assert.equal((await call(t, cookie, 'POST', '/api/undo')).statusCode, 409, 'nothing left to undo');

  const failed = await call(t, cookie, 'POST', '/api/actions', { label: 'x', place: {}, actions: [{ type: 'done', threadId }, { type: 'trash', threadId: 'missing-thread' }] });
  assert.equal(failed.statusCode, 404);
  assert.equal(row(t, 'threads', threadId).status, 'inbox');
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM history WHERE list = 'undo'").get()!.n, 0, 'the failed batch left no step');
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM history WHERE list = 'redo'").get()!.n, 2, 'and did not empty the redo list');
});

test('undo keeps mail that arrived after the step', async () => {
  const { t, cookie, accountId, threadId, reply, act, undo } = await setup();
  await act('Moved to Reply', { type: 'triage', threadId, bucketId: reply, due: null });

  // New mail arrives in the thread: the engine adds a message, updates the summary and marks it unread.
  const later = Date.now() + 1000;
  const messageId = seedMessage(t, accountId, threadId, 'Second reminder.', later);
  t.db.prepare("UPDATE threads SET snippet = 'Second reminder.', date = ?, unread = 1 WHERE id = ?").run(later, threadId);

  await undo();
  const r = row(t, 'threads', threadId);
  assert.deepEqual(pick(r, 'status', 'bucket_id', 'snippet', 'date', 'unread'),
    { status: 'inbox', bucket_id: null, snippet: 'Second reminder.', date: later, unread: 1 });
  const thread = (await call(t, cookie, 'GET', `/api/threads/${threadId}`)).json() as ThreadView;
  assert.deepEqual(thread.messages.map((m) => m.id).at(-1), messageId);
  assert.equal(thread.messages.length, 2);

  // Done, then new mail brings the thread back to the inbox: undoing Done leaves it in the inbox with its new mail.
  await act('Done', { type: 'done', threadId });
  t.db.prepare("UPDATE threads SET status = 'inbox', unread = 1 WHERE id = ?").run(threadId);
  await undo();
  assert.deepEqual(pick(row(t, 'threads', threadId), 'status', 'unread'), { status: 'inbox', unread: 1 });
});

test('opening marks read and lifts a kick without an undo step; state and history limit', async () => {
  const { t, cookie, userId, accountId, threadId, reply, act } = await setup();
  await act('Moved to Reply', { type: 'triage', threadId, bucketId: reply, due: null });
  await act('Kicked', { type: 'kick', threadId });
  t.db.prepare('UPDATE threads SET unread = 1 WHERE id = ?').run(threadId);
  const opened = await call(t, cookie, 'POST', `/api/threads/${threadId}/open`);
  assert.equal(opened.statusCode, 200);
  assert.deepEqual(pick(row(t, 'threads', threadId), 'unread', 'kicked_at'), { unread: 0, kicked_at: null });
  assert.equal((await call(t, cookie, 'GET', '/api/state')).json().undoLabel, 'Kicked');

  const other = seedThread(t, userId, accountId, 'Lunch?');
  for (let i = 0; i < 55; i++) await act(`Step ${i}`, { type: 'setDue', threadId: other, due: i % 2 === 0 ? '2026-12-11' : '2026-12-12' });
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM history WHERE list = 'undo'").get()!.n, 50);

  const state = (await call(t, cookie, 'GET', '/api/state')).json();
  assert.equal(state.user.email, 'sam@example.test');
  assert.equal(state.undoLabel, 'Step 54');
  assert.deepEqual(new Set(state.threads.map((x: ThreadView) => x.id)), new Set([threadId, other]));
  assert.equal(state.threads.find((x: ThreadView) => x.id === threadId).messages[0].body, 'Please pay invoice 42.');
  assert.equal(state.accounts[0].short, 'work@example');
});

test('another user cannot touch my threads', async () => {
  const { t, threadId } = await setup();
  const otherUser = 'other-user-id';
  t.db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, 'o@example.test', 'O', 'x', 0)").run(otherUser);
  const { applyActions } = await import('../src/state/actions.ts');
  assert.throws(() => applyActions(t.db, t.ctx.hub, t.ctx.engine, otherUser, 'x', {}, [{ type: 'done', threadId }]), /no thread/);
  assert.equal(row(t, 'threads', threadId).status, 'inbox');
});

