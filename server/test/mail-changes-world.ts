// The shared setup of the tests of changes on the mail server (Done, Bin, undo and \Seen), end to end against the fake
// IMAP server on 127.0.0.1: the core's actions, undo and opening a thread queue the changes, the account runner makes
// them, and the fake records every command. Never a real mailbox. Every person and address here is invented.
import type { TestContext } from 'node:test';
import { randomBytes } from 'node:crypto';
import { openMemoryDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { encryptSecret } from '../src/crypto.ts';
import type { Config } from '../src/config.ts';
import type { Action, MailEngine } from '../src/types.ts';
import { createHub } from '../src/events.ts';
import { applyActions, openThread, undo } from '../src/state/actions.ts';
import { createMailEngineWith } from '../src/mail/index.ts';
import { FakeImap, PASSWORD, eml, waitFor } from './mail-fake-imap.ts';
import type { FakeMessage } from './mail-fake-imap.ts';

const KEY = randomBytes(32);
export const DAY = 86_400_000;
export const ROBIN = 'Robin Vale <robin@example.org>';
export const JO = 'Jo Park <jo@example.net>';
export const SAM = 'Sam Ortega <sam@example.com>';

/** Every command that could change a mailbox, as the fake records them. */
export const WRITES = ['UID STORE', 'STORE', 'UID COPY', 'COPY', 'EXPUNGE', 'UID EXPUNGE', 'CREATE', 'DELETE', 'RENAME', 'APPEND'];

export interface World {
  imap: FakeImap;
  db: DB;
  log: string[];
  arrivals: string[];
  engine: MailEngine;
  /** A fresh engine on the same database, as after a restart. */
  restart(): Promise<void>;
  /** One undo step; its label is the first action's type. */
  act(...actions: Action[]): void;
  undo(): string;
  open(threadId: string): void;
  close(): Promise<void>;
}

export interface WorldOptions {
  archive?: 'named' | 'none';
  trash?: 'named' | 'none';
  caps?: string[];
  mail?: (imap: FakeImap) => void;
}

export async function world(t: TestContext, opts: WorldOptions = {}): Promise<World> {
  const imap = new FakeImap();
  if (opts.caps) imap.caps = opts.caps;
  // The fake does not advertise SPECIAL-USE, so these are found by name (the flags are what a real server would list).
  if ((opts.archive ?? 'named') === 'named') imap.addBox('Archive', 44, '\\HasNoChildren \\Archive');
  if ((opts.trash ?? 'named') === 'named') imap.addBox('Trash', 55, '\\HasNoChildren \\Trash');
  opts.mail?.(imap);
  await imap.listen();
  const db = openMemoryDb();
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'sam@example.com', 'Sam', 'x', 0)").run();
  db.prepare(`INSERT INTO mail_accounts (id, user_id, email, name, position, imap_host, imap_port, imap_tls, imap_username, imap_password_enc,
                smtp_host, smtp_port, smtp_tls, smtp_username, smtp_password_enc, created_at, sync_state)
              VALUES ('a1', 'u1', 'sam@example.com', 'Sam Ortega', 0, '127.0.0.1', ?, 'tls', 'sam', ?, '127.0.0.1', 9, 'starttls', 'sam', ?, 0, 'new')`)
    .run(imap.port, encryptSecret(KEY, PASSWORD), encryptSecret(KEY, PASSWORD));
  const log: string[] = [];
  const arrivals: string[] = [];
  const config: Config = { dataDir: '/nonexistent', secretKey: KEY, host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1' };
  const make = () => createMailEngineWith({
    db, config,
    events: { threadsChanged: () => {}, arrival: (_u, waitId) => { arrivals.push(waitId); }, accountChanged: () => {} },
  }, { tls: { rejectUnauthorized: false }, sentCopyDelayMs: 60_000, imapSilenceMs: 60_000, log: line => { log.push(line); } });
  const hub = createHub();
  const w: World = {
    imap, db, log, arrivals, engine: make(),
    async restart() {
      await w.engine.stop();
      w.engine = make();
      await w.engine.start();
    },
    act(...actions) { applyActions(db, hub, w.engine, 'u1', actions[0]!.type, {}, actions); },
    undo() { return undo(db, hub, w.engine, 'u1').undone; },
    open(threadId) { openThread(db, hub, w.engine, 'u1', threadId); },
    async close() { await w.engine.stop(); await imap.close(); },
  };
  t.after(() => w.close());
  await w.engine.start();
  await waitFor('the first sync', () => account(db).sync_state === 'ok');
  await waitFor('IDLE on INBOX', () => imap.commands.includes('IDLE'));
  return w;
}

export const account = (db: DB) => ({ ...db.prepare('SELECT sync_state, sync_error, archive_path, trash_path FROM mail_accounts WHERE id = ?').get('a1') } as
  { sync_state: string; sync_error: string | null; archive_path: string | null; trash_path: string | null });
export const count = (db: DB, sql: string, ...args: string[]) => (db.prepare(sql).get(...args) as { n: number }).n;
/** How many changes are queued for the mail server. */
export const queued = (db: DB) => count(db, 'SELECT COUNT(*) AS n FROM mail_changes');
/** The queued changes' kinds, in the order the engine makes them. */
export const kinds = (db: DB) => (db.prepare('SELECT kind FROM mail_changes ORDER BY id').all() as { kind: string }[]).map(r => r.kind);
export const where = (db: DB, messageId: string) => ({ ...db.prepare('SELECT folder_path, uidvalidity, uid, moved_from FROM messages WHERE message_id = ?').get(messageId) });
export const threadOf = (db: DB, messageId: string) => (db.prepare('SELECT thread_id FROM messages WHERE message_id = ?').get(messageId) as { thread_id: string }).thread_id;
export const thread = (db: DB, id: string) => ({ ...db.prepare('SELECT status, unread FROM threads WHERE id = ?').get(id) });
/** The message with this Message-ID in a mailbox of the fake. */
export const fakeMessage = (imap: FakeImap, box: string, messageId: string): FakeMessage => {
  const hit = imap.boxes.get(box)!.messages.find(m => /^Message-ID: <([^>]+)>/im.exec(m.raw.toString('utf8'))![1] === messageId);
  if (hit === undefined) throw new Error(`test: ${messageId} is not in ${box}`);
  return hit;
};
export const uidOf = (imap: FakeImap, box: string, messageId: string) => fakeMessage(imap, box, messageId).uid;
export const seenIn = (imap: FakeImap, box: string, messageId: string) => fakeMessage(imap, box, messageId).flags.has('\\Seen');
/** Every mailbox opened, read-only (EXAMINE) or read-write (SELECT), in order. */
export const opens = (imap: FakeImap) => imap.lines.filter(l => /^(SELECT|EXAMINE) /.test(l));
export const selects = (imap: FakeImap) => [...new Set(imap.lines.filter(l => l.startsWith('SELECT ')))];

export const done = (db: DB, messageId: string): Action => ({ type: 'done', threadId: threadOf(db, messageId) });
export const bin = (db: DB, messageId: string): Action => ({ type: 'trash', threadId: threadOf(db, messageId) });

/** Robin's thread (two INBOX messages and your reply in Sent) and Jo's (one INBOX message), all already read. */
export function twoThreads(imap: FakeImap): void {
  const now = Date.now();
  imap.add('INBOX', eml({ id: 'r1@example.org', from: ROBIN, subject: 'Shelf order', date: new Date(now - 3 * DAY) }), { seen: true });
  imap.add('Sent', eml({ id: 's1@example.com', from: SAM, to: ROBIN, subject: 'Re: Shelf order', inReplyTo: 'r1@example.org', date: new Date(now - 2 * DAY) }), { seen: true, date: new Date(now - 2 * DAY) });
  imap.add('INBOX', eml({ id: 'r2@example.org', from: ROBIN, subject: 'Re: Shelf order', inReplyTo: 's1@example.com', date: new Date(now - DAY) }), { seen: true });
  imap.add('INBOX', eml({ id: 'j1@example.net', from: JO, subject: 'Lunch?', date: new Date(now - DAY) }), { seen: true });
}

export { eml, waitFor };
