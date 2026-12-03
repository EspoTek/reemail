// Triage: actions as one undo step, undo and redo, and opening a thread. Semantics follow mockups/shared/core.js.
import type { DB } from '../db.ts';
import { tx } from '../db.ts';
import type { Action, MailEngine, ServerEvent } from '../types.ts';
import type { Hub } from '../events.ts';
import { HttpError, notFound } from '../http/errors.ts';
import { Step, revert, type Touched } from './step.ts';
import { clearList, drop, latestOrNull, push, type List } from './history.ts';
import { queueMailChanges, queueSeen } from './mailchanges.ts';
import { huesInUse, pickHue } from './hues.ts';
import { bucketsEvent, threadsEvent, todosEvent, undoEvent, waitsEvent, type BucketRow, type ThreadRow, type WaitRow } from './views.ts';

/** The most JSON a step's place may hold (bytes). */
const PLACE_MAX = 1024;

export interface Changes {
  events: ServerEvent[];
}

export type Place = Record<string, unknown>;

function ownThread(db: DB, userId: string, id: string): ThreadRow {
  const row = db.prepare('SELECT * FROM threads WHERE id = ? AND user_id = ?').get(id, userId) as ThreadRow | undefined;
  if (row === undefined) throw notFound('thread', id);
  return row;
}

/** A thread to sort. Spam is sorted only once Not spam has taken it out of the Junk folder. */
function sortableThread(db: DB, userId: string, id: string): ThreadRow {
  const t = ownThread(db, userId, id);
  if (t.status === 'spam') throw new HttpError(400, 'This email is in spam. Take it out with Not spam first, then sort it.');
  return t;
}

function ownWait(db: DB, userId: string, id: string): WaitRow {
  const row = db.prepare('SELECT * FROM waits WHERE id = ? AND user_id = ?').get(id, userId) as WaitRow | undefined;
  if (row === undefined) throw notFound('wait', id);
  return row;
}

function ownBucket(db: DB, userId: string, id: string): BucketRow {
  const row = db.prepare('SELECT * FROM buckets WHERE id = ? AND user_id = ?').get(id, userId) as BucketRow | undefined;
  if (row === undefined) throw notFound('bucket', id);
  return row;
}

/** Todos that are ticked off are kept but leave the list; only open ones can be changed. */
function requireOpenTodo(db: DB, userId: string, id: string): void {
  if (db.prepare('SELECT 1 FROM todos WHERE id = ? AND user_id = ? AND done_at IS NULL').get(id, userId) === undefined) throw notFound('open todo', id);
}

function requireOwnedAccount(db: DB, userId: string, id: string): void {
  if (db.prepare('SELECT 1 FROM mail_accounts WHERE id = ? AND user_id = ?').get(id, userId) === undefined) throw notFound('mail account', id);
}

function requireFreeId(db: DB, table: 'waits' | 'buckets' | 'todos', id: string): void {
  if (db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id) !== undefined) throw new HttpError(409, `The id ${id} is already taken; make up a new one.`);
}

function realDate(due: string | null): string | null {
  if (due === null) return null;
  const d = new Date(`${due}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== due) throw new HttpError(400, `${due} is not a real date.`);
  return due;
}

function trimmed(value: string, what: string): string {
  const out = value.trim();
  if (out === '') throw new HttpError(400, `The ${what} cannot be blank.`);
  return out;
}

/** "Re: Fwd: Invoice 42" -> "Invoice 42". */
export function stripReplyPrefixes(subject: string): string {
  return subject.replace(/^(?:\s*(?:re|fwd?|fw)\s*:\s*)+/i, '').trim();
}

/** The ids of an account's buckets in their order. */
function bucketOrder(db: DB, accountId: string): string[] {
  return (db.prepare('SELECT id FROM buckets WHERE account_id = ? ORDER BY position, created_at, id').all(accountId) as { id: string }[]).map((b) => b.id);
}

/** Give the buckets positions 0..n-1 in this order, recording each one that changes in the step. */
function renumber(db: DB, step: Step, ids: string[]): void {
  ids.forEach((id, position) => {
    const { position: was } = db.prepare('SELECT position FROM buckets WHERE id = ?').get(id) as { position: number };
    if (was !== position) step.update('buckets', id, { position });
  });
}

function applyOne(db: DB, step: Step, userId: string, a: Action): void {
  const now = Date.now();
  switch (a.type) {
    case 'triage': {
      const t = sortableThread(db, userId, a.threadId);
      const b = ownBucket(db, userId, a.bucketId);
      if (b.account_id !== t.account_id) throw new HttpError(400, `The bucket ${b.name} belongs to another email account than this email, so it cannot go there.`);
      step.update('threads', a.threadId, { status: 'bucket', bucket_id: a.bucketId, due: realDate(a.due), unread: 0, kicked_at: null });
      return;
    }
    case 'setDue':
      sortableThread(db, userId, a.threadId);
      step.update('threads', a.threadId, { due: realDate(a.due), kicked_at: null });
      return;
    case 'done':
    case 'trash':
      sortableThread(db, userId, a.threadId);
      step.update('threads', a.threadId, { status: a.type, due: null, unread: 0, kicked_at: null });
      return;
    case 'untriage':
      sortableThread(db, userId, a.threadId);
      step.update('threads', a.threadId, { status: 'inbox', bucket_id: null, due: null, kicked_at: null });
      return;
    case 'notSpam': {
      const t = ownThread(db, userId, a.threadId);
      if (t.status !== 'spam') throw new HttpError(400, 'This email is not in spam.');
      // To new mail, to be sorted like any other. Its mail moves from Junk to INBOX on the server (mailchanges.ts).
      step.update('threads', a.threadId, { status: 'inbox' });
      return;
    }
    case 'kick':
      sortableThread(db, userId, a.threadId);
      step.update('threads', a.threadId, { kicked_at: now });
      return;
    case 'addWaiting':
      requireFreeId(db, 'waits', a.id);
      requireOwnedAccount(db, userId, a.accountId);
      step.insert('waits', {
        id: a.id, user_id: userId, account_id: a.accountId, who: trimmed(a.who, 'name of who you are waiting on'),
        email: a.email === null ? null : a.email.trim() || null, note: a.note.trim(), created_at: now,
        thread_id: null, arrived_at: null, acked: 0,
      });
      return;
    case 'waitOnThread': {
      requireFreeId(db, 'waits', a.id);
      const t = sortableThread(db, userId, a.threadId);
      step.insert('waits', {
        // A sender with no display name is shown by address.
        id: a.id, user_id: userId, account_id: t.account_id, who: t.from_name.trim() || t.from_email,
        email: t.from_email, note: stripReplyPrefixes(t.subject), created_at: now,
        thread_id: null, arrived_at: null, acked: 0,
      });
      return;
    }
    case 'removeWaiting':
      ownWait(db, userId, a.waitId);
      step.remove('waits', a.waitId);
      return;
    case 'ackArrival': {
      const w = ownWait(db, userId, a.waitId);
      if (w.thread_id === null) throw new HttpError(409, `Nothing has arrived yet for wait ${a.waitId}, so there is nothing to acknowledge.`);
      step.update('waits', a.waitId, { acked: 1 });
      return;
    }
    case 'addBucket': {
      requireFreeId(db, 'buckets', a.id);
      requireOwnedAccount(db, userId, a.accountId);
      step.insert('buckets', {
        id: a.id, user_id: userId, account_id: a.accountId, name: trimmed(a.name, 'bucket name'),
        position: bucketOrder(db, a.accountId).length, created_at: now, hue: pickHue(huesInUse(db, userId)), on_everything_home: 0,
      });
      return;
    }
    case 'renameBucket':
      ownBucket(db, userId, a.bucketId);
      step.update('buckets', a.bucketId, { name: trimmed(a.name, 'bucket name') });
      return;
    case 'deleteBucket': {
      const b = ownBucket(db, userId, a.bucketId);
      // Its mail goes back to new mail. Threads it no longer holds (Done or binned from it) only stop pointing at it.
      // Both go through the step, before the bucket goes, so undo can point them at it again: the foreign key's
      // ON DELETE SET NULL never fires.
      const threads = db.prepare('SELECT id, status FROM threads WHERE bucket_id = ?').all(b.id) as { id: string; status: string }[];
      for (const t of threads) {
        step.update('threads', t.id, t.status === 'bucket' ? { status: 'inbox', bucket_id: null, due: null, kicked_at: null } : { bucket_id: null });
      }
      step.remove('buckets', b.id);
      renumber(db, step, bucketOrder(db, b.account_id));
      return;
    }
    case 'moveBucket': {
      const b = ownBucket(db, userId, a.bucketId);
      const order = bucketOrder(db, b.account_id).filter((id) => id !== b.id);
      if (a.position > order.length) {
        throw new HttpError(400, `That account has ${order.length + 1} buckets, so the position must be from 0 to ${order.length}.`);
      }
      order.splice(a.position, 0, b.id);
      renumber(db, step, order);
      return;
    }
    case 'setOnEverythingHome': {
      const b = ownBucket(db, userId, a.bucketId);
      const on = a.on ? 1 : 0;
      if (b.on_everything_home !== on) step.update('buckets', b.id, { on_everything_home: on });
      return;
    }
    case 'addTodo': {
      requireFreeId(db, 'todos', a.id);
      const accountId = a.threadId === null ? null : ownThread(db, userId, a.threadId).account_id;
      step.insert('todos', {
        id: a.id, user_id: userId, text: trimmed(a.text, 'todo'), due: realDate(a.due),
        thread_id: a.threadId, account_id: accountId, created_at: now, done_at: null,
      });
      return;
    }
    case 'editTodo':
      requireOpenTodo(db, userId, a.todoId);
      step.update('todos', a.todoId, { text: trimmed(a.text, 'todo') });
      return;
    case 'setTodoDue':
      requireOpenTodo(db, userId, a.todoId);
      step.update('todos', a.todoId, { due: realDate(a.due) });
      return;
    case 'completeTodo':
      requireOpenTodo(db, userId, a.todoId);
      step.update('todos', a.todoId, { done_at: now });
      return;
    case 'deleteTodo':
      requireOpenTodo(db, userId, a.todoId);
      step.remove('todos', a.todoId);
      return;
  }
}

function eventsFor(db: DB, userId: string, touched: Touched): ServerEvent[] {
  const events: ServerEvent[] = [];
  if (touched.buckets) events.push(bucketsEvent(db, userId));
  if (touched.waits) events.push(waitsEvent(db, userId));
  if (touched.todos) events.push(todosEvent(db, userId));
  // touched.threads includes threads a changed wait points at, since a wait can pull a thread into the active set.
  if (touched.threads.size > 0) events.push(threadsEvent(db, userId, touched.threads));
  return events;
}

function requireSmallPlace(place: Place): void {
  if (Buffer.byteLength(JSON.stringify(place)) > PLACE_MAX) throw new HttpError(400, `The place is more than ${PLACE_MAX} bytes of JSON, which is the most a step can keep.`);
}

/**
 * Apply actions in one transaction as one undo step, then broadcast what changed. A step empties the redo list. Actions
 * that change nothing (Done on a thread that is already Done, a bucket moved to where it is) make no step, so undo
 * still takes back the step before.
 */
export function applyActions(db: DB, hub: Hub, engine: MailEngine, userId: string, label: string, place: Place, actions: Action[]): Changes {
  requireSmallPlace(place);
  const { touched, accounts } = tx(db, () => {
    const step = new Step(db);
    for (const a of actions) applyOne(db, step, userId, a);
    const accounts = queueMailChanges(db, step.touched, 'apply');
    const changes = step.changes();
    if (changes.length > 0) {
      clearList(db, userId, 'redo');
      push(db, userId, 'undo', label.trim(), place, changes);
    }
    return { touched: step.touched, accounts };
  });
  for (const accountId of accounts) engine.changesQueued(accountId);
  const events = [...eventsFor(db, userId, touched), undoEvent(db, userId)];
  hub.publish(userId, events);
  return { events };
}

/**
 * Take back the latest step of one list and put what that changed on the other: undo takes from the undo list, redo
 * from the redo list. A step whose every change has been changed again since (by new mail, or by opening the thread)
 * changes nothing: it leaves its list all the same, nothing goes on the other list, and the label says so.
 */
function takeBack(db: DB, hub: Hub, engine: MailEngine, userId: string, from: List): { label: string; place: Place; events: ServerEvent[] } {
  const to: List = from === 'undo' ? 'redo' : 'undo';
  const { label, place, touched, accounts } = tx(db, () => {
    const entry = latestOrNull(db, userId, from);
    if (entry === null) throw new HttpError(409, from === 'undo' ? 'There is nothing to undo.' : 'There is nothing to redo.');
    const step = revert(db, entry.changes);
    // Redo makes the same mail-server changes as the action did the first time.
    const accounts = queueMailChanges(db, step.touched, from === 'undo' ? 'undo' : 'apply');
    drop(db, entry.id);
    const changes = step.changes();
    if (changes.length > 0) push(db, userId, to, entry.label, entry.place, changes);
    const label = changes.length > 0 ? entry.label
      : `${entry.label} (it had all changed since, so nothing was ${from === 'undo' ? 'put back' : 'done again'})`;
    return { label, place: entry.place, touched: step.touched, accounts };
  });
  for (const accountId of accounts) engine.changesQueued(accountId);
  const events = [...eventsFor(db, userId, touched), undoEvent(db, userId)];
  hub.publish(userId, events);
  return { label, place, events };
}

/** Take back the latest step; redo can do it again. */
export function undo(db: DB, hub: Hub, engine: MailEngine, userId: string): Changes & { undone: string; place: Place } {
  const { label, place, events } = takeBack(db, hub, engine, userId, 'undo');
  return { undone: label, place, events };
}

/** Do the latest undone step again; undo can take it back again. */
export function redo(db: DB, hub: Hub, engine: MailEngine, userId: string): Changes & { redone: string; place: Place } {
  const { label, place, events } = takeBack(db, hub, engine, userId, 'redo');
  return { redone: label, place, events };
}

/** Opening a thread marks it read (here and on the mail server) and lifts a kick. Not a decision, so not an undo step. */
export function openThread(db: DB, hub: Hub, engine: MailEngine, userId: string, threadId: string): Changes {
  const t = ownThread(db, userId, threadId);
  const now = Date.now();
  const queued = tx(db, () => {
    db.prepare('UPDATE threads SET unread = 0, kicked_at = NULL, updated_at = ? WHERE id = ?').run(now, threadId);
    return t.unread === 1 && queueSeen(db, threadId, now);
  });
  if (queued) engine.changesQueued(t.account_id);
  const events = [threadsEvent(db, userId, [threadId])];
  hub.publish(userId, events);
  return { events };
}
