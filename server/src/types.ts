// Shared types: the shapes the API sends and the interface between the core and the mail engine.
import type { DB } from './db.ts';
import type { Config } from './config.ts';

// ───────────── what the API sends to clients ─────────────

export interface Person { name: string; email: string }

export interface AccountView {
  id: string;
  email: string;
  name: string;
  /** Short label for the UI, e.g. "sam@rivera". */
  short: string;
  position: number;
  syncState: 'new' | 'syncing' | 'ok' | 'error';
  syncError: string | null;
  lastSyncAt: number | null;
}

/** Account settings as an agent or the setup screen sends them. Passwords are write-only: never returned. */
export interface AccountSettings {
  email: string;
  name: string;
  imap: { host: string; port: number; tls: 'tls' | 'starttls'; username: string; password: string };
  smtp: { host: string; port: number; tls: 'tls' | 'starttls'; username: string; password: string };
}

export interface MessageView {
  id: string;
  from: Person;
  to: Person[];
  cc: Person[];
  date: number;
  mine: boolean;
  /** Plain text. Links are kept as U+E000 text U+E001 url U+E002. */
  body: string;
  snippet: string;
  /** attachments[n] is served at GET /api/messages/:id/attachments/:n. */
  attachments: AttachmentView[];
  /** A sentence when reemail could not read this email fully (no sender address, or stored as it arrived); null for normal mail. */
  problem: string | null;
  /** The email has an HTML version: GET /api/messages/:id/html shows it as sent. */
  hasHtml: boolean;
}

export interface ThreadView {
  id: string;
  accountId: string;
  subject: string;
  from: Person;
  date: number;
  snippet: string;
  status: 'inbox' | 'bucket' | 'done' | 'trash' | 'spam';
  bucketId: string | null;
  due: string | null;
  kickedAt: number | null;
  unread: boolean;
  attachments: AttachmentView[];
  messages: MessageView[];
}

/**
 * Older mail found on a mail server (GET /api/search/server): in the account's Sent, Archive or All Mail folder, and
 * not held by reemail. ref opens it (GET /api/found/:ref) and is its messages' id for attachments, the email as sent
 * and the original. from: its sender; for mail you sent, the first person it went to (as a thread of your own mail
 * shows). where: 'sent' when found in Sent, else 'archive'.
 */
export interface FoundView {
  ref: string;
  accountId: string;
  subject: string;
  from: Person;
  date: number;
  where: 'sent' | 'archive';
}

/** A search of older mail on the mail servers. notConnected: the addresses of accounts not searched, as they are not connected right now. */
export interface FoundSearch {
  found: FoundView[];
  notConnected: string[];
}

/** One email found on a mail server, read from there: message.id is its ref. */
export interface FoundMessage {
  ref: string;
  accountId: string;
  subject: string;
  where: 'sent' | 'archive';
  message: MessageView;
}

export interface AttachmentView {
  filename: string;
  contentType: string;
  size: number;
  /** Its link shows it in the browser (a PDF, a PNG, JPEG, GIF or WebP image, plain text); otherwise the file downloads. */
  opens: boolean;
}

/**
 * A bucket belongs to one mail account; position orders the buckets within that account (0..n-1). onEverythingHome:
 * whether it is one of the buckets shown on the Everything home page (an account's own home page shows all of its).
 */
export interface BucketView { id: string; accountId: string; name: string; position: number; hue: number; onEverythingHome: boolean }   // hue: OKLCH degrees (state/hues.ts)

/** An open todo (not ticked off, not deleted). Todos belong to the person, not to an account. */
export interface TodoView {
  id: string;
  text: string;
  due: string | null;
  createdAt: number;
  /** The email it was made from, if any (that thread may be Done by now). */
  threadId: string | null;
  accountId: string | null;
}

export interface WaitView {
  id: string;
  accountId: string;
  who: string;
  email: string | null;
  note: string;
  createdAt: number;
  threadId: string | null;
  arrivedAt: number | null;
  acked: boolean;
}

/** The reemail login. twoStep: null when signing in asks only for the password; otherwise it also asks for a code. */
export interface User {
  id: string;
  email: string;
  name: string;
  twoStep: { recoveryCodesLeft: number } | null;
}

/** GET /api/state: everything the web app needs to start. Threads: status inbox or bucket, plus any thread a wait points at. */
export interface StateSnapshot {
  user: User;
  accounts: AccountView[];
  buckets: BucketView[];
  threads: ThreadView[];
  waits: WaitView[];
  todos: TodoView[];
  undoLabel: string | null;
  redoLabel: string | null;
  serverTime: number;
}

/** Server-sent events on GET /api/events. Each carries the authoritative rows that changed. */
export type ServerEvent =
  | { type: 'threads'; threads: ThreadView[]; removedIds: string[] }   // upserts; removedIds left the active set
  | { type: 'buckets'; buckets: BucketView[] }                          // the full list
  | { type: 'waits'; waits: WaitView[] }                                // the full list
  | { type: 'todos'; todos: TodoView[] }                                // the full list of open todos
  | { type: 'accounts'; accounts: AccountView[] }                       // the full list
  | { type: 'arrival'; waitId: string; threadId: string }               // waited-on mail arrived: front and centre
  | { type: 'undo'; label: string | null; redoLabel: string | null }     // what undo and redo would do now
  | { type: 'resync' };                                                 // client should GET /api/state again

// ───────────── triage actions (POST /api/actions) ─────────────
// A request holds one or more actions and is ONE undo step with the given label.

export type Action =
  | { type: 'triage'; threadId: string; bucketId: string; due: string | null }
  | { type: 'setDue'; threadId: string; due: string | null }
  | { type: 'done'; threadId: string }
  | { type: 'trash'; threadId: string }
  | { type: 'untriage'; threadId: string }
  | { type: 'notSpam'; threadId: string }                             // out of spam to new mail; its mail moves from Junk to INBOX
  | { type: 'kick'; threadId: string }
  | { type: 'addWaiting'; id: string; accountId: string; who: string; email: string | null; note: string }
  | { type: 'waitOnThread'; id: string; threadId: string }
  | { type: 'removeWaiting'; waitId: string }
  | { type: 'ackArrival'; waitId: string }
  | { type: 'addBucket'; id: string; accountId: string; name: string }
  | { type: 'renameBucket'; bucketId: string; name: string }
  | { type: 'deleteBucket'; bucketId: string }                          // its threads go back to new mail
  | { type: 'moveBucket'; bucketId: string; position: number }          // 0-based index in the bucket order
  | { type: 'setOnEverythingHome'; bucketId: string; on: boolean }      // shown on the Everything home page or not
  | { type: 'addTodo'; id: string; text: string; due: string | null; threadId: string | null }
  | { type: 'editTodo'; todoId: string; text: string }
  | { type: 'setTodoDue'; todoId: string; due: string | null }
  | { type: 'completeTodo'; todoId: string }
  | { type: 'deleteTodo'; todoId: string };

/** Not undoable, not decisions: POST /api/threads/:id/open marks it read and lifts a kick. */

// ───────────── the mail engine (src/mail), used by the core ─────────────

export interface ConnectionTest {
  imap: { ok: true } | { ok: false; error: string };
  smtp: { ok: true } | { ok: false; error: string };
}

/** What the user wrote, for a reply, a forward or a new email. html: formatted body (inline images reference /api/uploads/<id>); attachments: upload ids. */
export interface Draft {
  html: string;
  to: Person[];
  cc: Person[];
  attachments: string[];
}

/** A reply or a forward, which quotes another email: the quoted email's date is written in the writer's time zone. */
export interface QuotingDraft extends Draft {
  /** An IANA time zone, e.g. Europe/Paris. */
  timeZone: string;
}

export interface MailEngineEvents {
  /** Threads were created or changed by incoming or sent mail. */
  threadsChanged(userId: string, threadIds: string[]): void;
  /** A waited-on email arrived. The wait row is already updated. */
  arrival(userId: string, waitId: string, threadId: string): void;
  /** An account's sync state changed. */
  accountChanged(userId: string, accountId: string): void;
}

export interface MailEngine {
  /** Connect every account and keep them in sync (initial sync, then live via IDLE, reconnecting on failure). */
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Begin syncing an account that was just added. */
  accountAdded(accountId: string): void;
  /** Disconnect an account that is being removed (the core deletes its rows). */
  accountRemoved(accountId: string): Promise<void>;
  /** Log in to IMAP and SMTP with these settings without saving anything. */
  testConnection(settings: AccountSettings): Promise<ConnectionTest>;
  /**
   * Send a reply in a thread from its account, quoting the email it answers (fetched from the mail server: HTTP
   * error 503 when the account is not connected), store it in the thread, and make sure a copy is in the Sent folder.
   */
  sendReply(userId: string, threadId: string, draft: QuotingDraft): Promise<MessageView>;
  /** Forward the thread's latest email from someone else (or your own, when there is none), with its attachments, below the draft's text; stored in the same thread. */
  forward(userId: string, threadId: string, draft: QuotingDraft): Promise<MessageView>;
  /** Send a new email from an account. It starts a thread of its own. */
  compose(userId: string, accountId: string, subject: string, draft: Draft): Promise<{ threadId: string; message: MessageView }>;
  /**
   * The raw source of a stored message (its id) or of one found on a mail server (its ref, FoundView), fetched from
   * the mail server read-only (BODY.PEEK) over the account's connection. HTTP errors: 404 when the message is not this
   * user's or no longer on the server, 503 when the account is not connected right now.
   */
  fetchSource(userId: string, messageId: string): Promise<Buffer>;
  /**
   * Older mail on the mail servers: every word in the subject, sender, To, Cc or text of an email in an account's
   * Sent, Archive or All Mail folder that reemail does not hold. Every account of this user's, or one (a 404 when it
   * is not theirs). Newest first, at most 50. Read-only (IMAP SEARCH in folders opened with EXAMINE).
   */
  searchServer(userId: string, q: string, accountId: string | undefined): Promise<FoundSearch>;
  /** An email found on a mail server, read from there and not stored. HTTP errors as fetchSource. */
  openFound(userId: string, ref: string): Promise<FoundMessage>;
  /**
   * Stores an email found on a mail server, so it can be replied to or forwarded: in the conversation it belongs to,
   * or as a thread of its own, filed as Done. Changes nothing on the mail server. Returns the thread's id.
   */
  keepFound(userId: string, ref: string): Promise<string>;
  /** An action or undo queued changes in this account's mail_changes: work through them now (also done on every connect). */
  changesQueued(accountId: string): void;
  /** The folders that can be switched on for an account, from the mail server now. HTTP error 503 when the account is not connected right now. */
  listFolders(accountId: string): Promise<{ path: string; label: string }[]>;
  /** A folder was switched on or off for this account: read the switched-on folders now. */
  foldersChanged(accountId: string): void;
}

/** A folder that can be switched on for an account. label: its path for people. on: read, and sorted like INBOX. */
export interface FolderView {
  path: string;
  label: string;
  on: boolean;
}

export interface MailEngineDeps {
  db: DB;
  config: Config;
  events: MailEngineEvents;
}
