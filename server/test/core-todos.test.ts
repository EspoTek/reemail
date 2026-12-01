// Todos: the person's list (not an account's), each change an undoable step, open ones in the state and the events.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerEvent, TodoView } from '../src/types.ts';
import { call, makeApp, owner, row, seedAccount, seedThread } from './core-helpers.ts';

async function setup() {
  const t = await makeApp();
  const { cookie, userId } = await owner(t);
  const accountId = seedAccount(t, userId);
  const threadId = seedThread(t, userId, accountId, 'Your Klaviyo plan');
  const post = (actions: object[]) => call(t, cookie, 'POST', '/api/actions', { label: 'Todo', place: { screen: 'todos' }, actions });
  const act = async (...actions: object[]) => {
    const res = await post(actions);
    assert.equal(res.statusCode, 200, res.body);
    return res.json().events as ServerEvent[];
  };
  const undo = async () => {
    const res = await call(t, cookie, 'POST', '/api/undo');
    assert.equal(res.statusCode, 200, res.body);
    return res.json().events as ServerEvent[];
  };
  const open = async () => (await call(t, cookie, 'GET', '/api/state')).json().todos as TodoView[];
  const todosIn = (events: ServerEvent[]) => (events.find((e) => e.type === 'todos') as Extract<ServerEvent, { type: 'todos' }>).todos;
  return { t, cookie, userId, accountId, threadId, post, act, undo, open, todosIn };
}

test('add, edit, set a date, tick off and delete, each undoable, with the open list in the events and the state', async () => {
  const { t, accountId, threadId, act, undo, open, todosIn } = await setup();
  const added = await act({ type: 'addTodo', id: 'todo-klaviyo-1', text: '  Delete Klaviyo account ', due: null, threadId });
  await act({ type: 'addTodo', id: 'todo-plain-0001', text: 'Buy stamps', due: '2026-12-08', threadId: null });
  const list = await open();
  assert.deepEqual(list.map((x) => [x.id, x.text, x.due, x.threadId, x.accountId]), [
    ['todo-klaviyo-1', 'Delete Klaviyo account', null, threadId, accountId],
    ['todo-plain-0001', 'Buy stamps', '2026-12-08', null, null],
  ], 'oldest first, the account taken from the email');
  assert.equal(typeof list[0]!.createdAt, 'number');
  assert.deepEqual(todosIn(added).map((x) => x.id), ['todo-klaviyo-1']);
  assert.deepEqual(added.map((e) => e.type), ['todos', 'undo'], 'a todo alone touches no thread');

  await act({ type: 'editTodo', todoId: 'todo-klaviyo-1', text: 'Close the Klaviyo account' });
  await act({ type: 'setTodoDue', todoId: 'todo-klaviyo-1', due: '2026-12-05' });
  assert.deepEqual([(await open())[0]!.text, (await open())[0]!.due], ['Close the Klaviyo account', '2026-12-05']);
  await undo();
  assert.equal((await open())[0]!.due, null);
  await undo();
  assert.equal((await open())[0]!.text, 'Delete Klaviyo account');

  const ticked = await act({ type: 'completeTodo', todoId: 'todo-klaviyo-1' });
  assert.deepEqual(todosIn(ticked).map((x) => x.id), ['todo-plain-0001'], 'a ticked-off todo leaves the list');
  assert.equal(typeof row(t, 'todos', 'todo-klaviyo-1')['done_at'], 'number', 'but is kept');
  assert.deepEqual(todosIn(await undo()).map((x) => x.id), ['todo-klaviyo-1', 'todo-plain-0001']);

  await act({ type: 'deleteTodo', todoId: 'todo-plain-0001' });
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM todos WHERE id = 'todo-plain-0001'").get()!['n'], 0);
  await undo();
  assert.deepEqual(row(t, 'todos', 'todo-plain-0001')['due'], '2026-12-08', 'it comes back as it was');
});

test('todos refuse what makes no sense', async () => {
  const { t, userId, threadId, post, act } = await setup();
  await act({ type: 'addTodo', id: 'todo-klaviyo-1', text: 'Delete Klaviyo account', due: null, threadId });
  const cases: [object, number, RegExp][] = [
    [{ type: 'addTodo', id: 'todo-klaviyo-1', text: 'Again', due: null, threadId: null }, 409, /already taken/],
    [{ type: 'addTodo', id: 'todo-blank-001', text: '   ', due: null, threadId: null }, 400, /todo cannot be blank/],
    [{ type: 'addTodo', id: 'todo-empty-001', text: '', due: null, threadId: null }, 400, /not valid/],
    [{ type: 'addTodo', id: 'todo-long-0001', text: 'x'.repeat(501), due: null, threadId: null }, 400, /not valid/],
    [{ type: 'addTodo', id: 'todo-date-0001', text: 'Pay', due: '2026-02-30', threadId: null }, 400, /not a real date/],
    [{ type: 'addTodo', id: 'todo-mail-0001', text: 'Pay', due: null, threadId: 'no-such-thread' }, 404, /no thread/],
    [{ type: 'editTodo', todoId: 'no-such-todo', text: 'X' }, 404, /no open todo with id no-such-todo/],
    [{ type: 'setTodoDue', todoId: 'todo-klaviyo-1', due: '2026-13-01' }, 400, /not a real date/],
  ];
  for (const [action, code, message] of cases) {
    const res = await post([action]);
    assert.equal(res.statusCode, code, `${JSON.stringify(action)}: ${res.body}`);
    assert.match(res.json().error, message);
  }
  // Once ticked off, a todo cannot be changed (another device may still show it).
  await act({ type: 'completeTodo', todoId: 'todo-klaviyo-1' });
  for (const action of [{ type: 'editTodo', todoId: 'todo-klaviyo-1', text: 'X' }, { type: 'completeTodo', todoId: 'todo-klaviyo-1' },
    { type: 'deleteTodo', todoId: 'todo-klaviyo-1' }]) {
    assert.equal((await post([action])).statusCode, 404);
  }
  // Another user's todos and emails are out of reach.
  t.db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('other-user', 'o@example.test', 'O', 'x', 0)").run();
  const { applyActions } = await import('../src/state/actions.ts');
  assert.throws(() => applyActions(t.db, t.ctx.hub, t.ctx.engine, 'other-user', 'x', {}, [{ type: 'addTodo', id: 'todo-other-01', text: 'X', due: null, threadId }]), /no thread/);
  await act({ type: 'addTodo', id: 'todo-mine-0001', text: 'Mine', due: null, threadId: null });
  assert.throws(() => applyActions(t.db, t.ctx.hub, t.ctx.engine, 'other-user', 'x', {}, [{ type: 'deleteTodo', todoId: 'todo-mine-0001' }]), /no open todo/);
  assert.equal(row(t, 'todos', 'todo-mine-0001')['user_id'], userId);
});

test('removing the account of the email a todo came from keeps the todo', async () => {
  const { t, cookie, accountId, threadId, act, open } = await setup();
  await act({ type: 'addTodo', id: 'todo-klaviyo-1', text: 'Delete Klaviyo account', due: null, threadId });
  assert.equal((await call(t, cookie, 'DELETE', `/api/accounts/${accountId}`)).statusCode, 200);
  assert.deepEqual((await open()).map((x) => [x.text, x.threadId, x.accountId]), [['Delete Klaviyo account', null, null]]);
});
