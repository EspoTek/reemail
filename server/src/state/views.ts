// Rows to API shapes, and the events that carry them to clients.
import type { DB } from '../db.ts';
import type { AccountView, AttachmentView, BucketView, MessageView, ServerEvent, ThreadView, TodoView, WaitView } from '../types.ts';
import type { AttachmentInfo } from '../mail/parse.ts';
import { notFound } from '../http/errors.ts';
import { labelOrNull } from './history.ts';

/**
 * The attachment types a browser shows by itself, served as exactly this type (GET /api/messages/:id/attachments/:n).
 * Images and text are sandboxed; a PDF is not, because Chrome's PDF viewer refuses a sandboxed document. Everything
 * else downloads.
 */
export const OPENS_IN_BROWSER = new Map<string, { type: string; sandbox: boolean }>([
  ['application/pdf', { type: 'application/pdf', sandbox: false }],
  ['image/png', { type: 'image/png', sandbox: true }],
  ['image/jpeg', { type: 'image/jpeg', sandbox: true }],
  ['image/gif', { type: 'image/gif', sandbox: true }],
  ['image/webp', { type: 'image/webp', sandbox: true }],
  ['text/plain', { type: 'text/plain; charset=utf-8', sandbox: true }],
]);

/** An email's attachments as the API shows them, saying which ones open in the browser. */
export function attachmentViews(list: AttachmentInfo[]): AttachmentView[] {
  return list.map(a => ({ filename: a.filename, contentType: a.contentType, size: a.size, opens: OPENS_IN_BROWSER.has(a.contentType.toLowerCase()) }));
}

export interface ThreadRow {
  id: string;
  user_id: string;
  account_id: string;
  subject: string;
  from_name: string;
  from_email: string;
  date: number;
  snippet: string;
  status: 'inbox' | 'bucket' | 'done' | 'trash' | 'spam';
  bucket_id: string | null;
  due: string | null;
  kicked_at: number | null;
  unread: number;
  created_at: number;
  updated_at: number;
}

interface MessageRow {
  id: string;
  thread_id: string;
  from_name: string;
  from_email: string;
  to_json: string;
  cc_json: string;
  date: number;
  body_text: string;
  snippet: string;
  attachments_json: string;
  mine: number;
  problem: string | null;
  has_html: number;
}

export interface AccountRow {
  id: string;
  user_id: string;
  email: string;
  name: string;
  position: number;
  imap_host: string;
  imap_port: number;
  imap_tls: 'tls' | 'starttls';
  imap_username: string;
  imap_password_enc: string;
  smtp_host: string;
  smtp_port: number;
  smtp_tls: 'tls' | 'starttls';
  smtp_username: string;
  smtp_password_enc: string;
  created_at: number;
  sync_state: 'new' | 'syncing' | 'ok' | 'error';
  sync_error: string | null;
  last_sync_at: number | null;
  sent_path: string | null;
}

export interface TodoRow {
  id: string;
  user_id: string;
  text: string;
  due: string | null;
  thread_id: string | null;
  account_id: string | null;
  created_at: number;
  done_at: number | null;
}

export interface WaitRow {
  id: string;
  user_id: string;
  account_id: string;
  who: string;
  email: string | null;
  note: string;
  created_at: number;
  thread_id: string | null;
  arrived_at: number | null;
  acked: number;
}

export interface BucketRow {
  id: string;
  user_id: string;
  account_id: string;
  name: string;
  position: number;
  hue: number;
  on_everything_home: number;   // 0 or 1
  created_at: number;
}

/**
 * The active set: what the web app holds. Unfinished threads (mail you sent only to others starts out Done, so it is
 * here once someone replies), plus any thread an open wait points at (an acknowledged wait no longer pulls its thread
 * in). `t` is the threads alias.
 */
const ACTIVE = `(t.status IN ('inbox', 'bucket')
  OR t.id IN (SELECT w.thread_id FROM waits w WHERE w.user_id = t.user_id AND w.acked = 0 AND w.thread_id IS NOT NULL))`;

function messageView(m: MessageRow): MessageView {
  return {
    id: m.id,
    from: { name: m.from_name, email: m.from_email },
    to: JSON.parse(m.to_json),
    cc: JSON.parse(m.cc_json),
    date: m.date,
    mine: m.mine === 1,
    body: m.body_text,
    snippet: m.snippet,
    attachments: attachmentViews(JSON.parse(m.attachments_json) as AttachmentInfo[]),
    problem: m.problem,
    hasHtml: m.has_html === 1,
  };
}

function threadView(t: ThreadRow, messages: MessageView[]): ThreadView {
  return {
    id: t.id,
    accountId: t.account_id,
    subject: t.subject,
    from: { name: t.from_name, email: t.from_email },
    date: t.date,
    snippet: t.snippet,
    status: t.status,
    bucketId: t.bucket_id,
    due: t.due,
    kickedAt: t.kicked_at,
    unread: t.unread === 1,
    attachments: messages.flatMap((m) => m.attachments),
    messages,
  };
}

/** Threads matching `where` (over alias t, with params), newest first, each with all its messages oldest first. */
function loadThreads(db: DB, where: string, params: (string | number)[]): ThreadView[] {
  const threads = db.prepare(`SELECT t.* FROM threads t WHERE ${where} ORDER BY t.date DESC`).all(...params) as unknown as ThreadRow[];
  if (threads.length === 0) return [];
  const byThread = new Map<string, MessageView[]>(threads.map((t) => [t.id, []]));
  const messages = db.prepare(
    `SELECT m.* FROM messages m JOIN threads t ON t.id = m.thread_id WHERE ${where} ORDER BY m.date ASC`
  ).iterate(...params) as unknown as Iterable<MessageRow>;
  for (const m of messages) byThread.get(m.thread_id)!.push(messageView(m));
  return threads.map((t) => threadView(t, byThread.get(t.id)!));
}

/** An account's spam (Check spam), newest first, each with its messages. */
export function spamThreads(db: DB, userId: string, accountId: string): ThreadView[] {
  return loadThreads(db, "t.user_id = ? AND t.account_id = ? AND t.status = 'spam'", [userId, accountId]);
}

export function activeThreads(db: DB, userId: string): ThreadView[] {
  return loadThreads(db, `t.user_id = ? AND ${ACTIVE}`, [userId]);
}

/** These threads of this user's (in any status), newest first, each with its messages. Ids that are not theirs are left out. */
export function threadsById(db: DB, userId: string, ids: string[]): ThreadView[] {
  return loadThreads(db, 't.user_id = ? AND t.id IN (SELECT value FROM json_each(?))', [userId, JSON.stringify(ids)]);
}

/** One thread of this user's, in any status, with its messages. A 404 when it is not theirs. */
export function thread(db: DB, userId: string, id: string): ThreadView {
  const found = loadThreads(db, 't.user_id = ? AND t.id = ?', [userId, id])[0];
  if (found === undefined) throw notFound('thread', id);
  return found;
}

/** The event for threads that changed: those still in the active set as upserts, the rest (or deleted ones) as removedIds. */
export function threadsEvent(db: DB, userId: string, ids: Iterable<string>): ServerEvent {
  const list = JSON.stringify([...new Set(ids)]);
  const threads = loadThreads(db, `t.user_id = ? AND t.id IN (SELECT value FROM json_each(?)) AND ${ACTIVE}`, [userId, list]);
  const kept = new Set(threads.map((t) => t.id));
  const removedIds = (JSON.parse(list) as string[]).filter((id) => !kept.has(id));
  return { type: 'threads', threads, removedIds };
}

export function accountView(a: AccountRow): AccountView {
  const [local, domain] = a.email.split('@') as [string, string | undefined];
  if (domain === undefined) throw new Error(`reemail: account ${a.id} has an email address without a domain`);
  return {
    id: a.id,
    email: a.email,
    name: a.name,
    short: `${local}@${domain.split('.')[0]}`,
    position: a.position,
    syncState: a.sync_state,
    syncError: a.sync_error,
    lastSyncAt: a.last_sync_at,
  };
}

export function accounts(db: DB, userId: string): AccountView[] {
  const rows = db.prepare('SELECT * FROM mail_accounts WHERE user_id = ? ORDER BY position, created_at').all(userId) as unknown as AccountRow[];
  return rows.map(accountView);
}

/** Every bucket of every account of this user's, account by account (in account order), each account's in its own order. */
export function buckets(db: DB, userId: string): BucketView[] {
  const rows = db.prepare(`SELECT b.* FROM buckets b JOIN mail_accounts a ON a.id = b.account_id
    WHERE b.user_id = ? ORDER BY a.position, a.created_at, a.id, b.position, b.created_at, b.id`).all(userId) as unknown as BucketRow[];
  // SQLite keeps the flag as 0 or 1: the app gets a real boolean.
  return rows.map((b) => ({ id: b.id, accountId: b.account_id, name: b.name, position: b.position, hue: b.hue, onEverythingHome: b.on_everything_home === 1 }));
}

function todoView(t: TodoRow): TodoView {
  return { id: t.id, text: t.text, due: t.due, createdAt: t.created_at, threadId: t.thread_id, accountId: t.account_id };
}

/** Open todos (not ticked off; deleted ones are gone). Oldest first. */
export function todos(db: DB, userId: string): TodoView[] {
  const rows = db.prepare('SELECT * FROM todos WHERE user_id = ? AND done_at IS NULL ORDER BY created_at, id').all(userId) as unknown as TodoRow[];
  return rows.map(todoView);
}

function waitView(w: WaitRow): WaitView {
  return {
    id: w.id,
    accountId: w.account_id,
    who: w.who,
    email: w.email,
    note: w.note,
    createdAt: w.created_at,
    threadId: w.thread_id,
    arrivedAt: w.arrived_at,
    acked: w.acked === 1,
  };
}

/** Open waits: still waiting, or arrived and not yet acknowledged. Oldest first. */
export function waits(db: DB, userId: string): WaitView[] {
  const rows = db.prepare('SELECT * FROM waits WHERE user_id = ? AND acked = 0 ORDER BY created_at, id').all(userId) as unknown as WaitRow[];
  return rows.map(waitView);
}

/** The label of the step undo would take back now, or null when there is nothing to undo. */
export const undoLabel = (db: DB, userId: string): string | null => labelOrNull(db, userId, 'undo');
/** The label of the step redo would do again now, or null when there is nothing to redo. */
export const redoLabel = (db: DB, userId: string): string | null => labelOrNull(db, userId, 'redo');

export const bucketsEvent = (db: DB, userId: string): ServerEvent => ({ type: 'buckets', buckets: buckets(db, userId) });
export const waitsEvent = (db: DB, userId: string): ServerEvent => ({ type: 'waits', waits: waits(db, userId) });
export const accountsEvent = (db: DB, userId: string): ServerEvent => ({ type: 'accounts', accounts: accounts(db, userId) });
export const todosEvent = (db: DB, userId: string): ServerEvent => ({ type: 'todos', todos: todos(db, userId) });
export const undoEvent = (db: DB, userId: string): ServerEvent => ({ type: 'undo', label: undoLabel(db, userId), redoLabel: redoLabel(db, userId) });
