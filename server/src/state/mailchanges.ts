// What reemail changes on the mail server for the sorting done in it. The changes are rows in mail_changes, written in
// the caller's transaction (an action, an undo or opening a thread) so that a crash cannot lose one; the mail engine
// makes them in order (src/mail/changes.ts).
//
// Per thread, from its status before a step (or its undo) to its status after it:
//   to Done                          its INBOX mail, and the mail Bin moved to the Trash, moves to the Archive folder
//   to Bin                           its INBOX mail, and the mail Done moved to the Archive, moves to the Trash folder
//   out of Bin to new mail or a      the mail Bin moved goes back where it came from, so a server that empties its
//   bucket, by undo or any other way Trash after a while does not delete it
//   out of Done by undo              the mail Done moved goes back where it came from
//   out of Done any other way        nothing: its mail stays in the Archive, as in any mail client
//   out of spam (Not spam)           its mail in the Junk folder moves to INBOX
//   back to spam (undo of Not spam)  the mail Not spam moved goes back to the Junk folder
//   unread before, read after        \Seen on its mail from other people, wherever that mail is by then
// A step's \Seen changes go in the queue before its moves, so mail is marked read even while a move of it is failing.
//
// messages.moved_from is the folder Done or Bin moved a message from, kept while it may be moved back there. A move
// whose reverse is queued before the engine has started it is dropped instead of being made twice.
import type { DB } from '../db.ts';
import type { Touched } from './step.ts';

/** IMAP calls the inbox INBOX on every server (RFC 3501), and the mail engine syncs it by that name. */
const INBOX = 'INBOX';

type Special = 'archive' | 'trash';
/** One end of a queued move: a named folder, or the account's Archive or Trash folder (looked up when the move is made). */
type End = { path: string; special: null } | { path: null; special: Special };
/** Where a message will be once its queued moves are made, as far as the rules above care. */
type Place = 'inbox' | Special | 'junk' | 'elsewhere';

const IN_INBOX: End = { path: INBOX, special: null };
const IN: Record<Special, End> = { archive: { path: null, special: 'archive' }, trash: { path: null, special: 'trash' } };

interface ThreadRow { id: string; account_id: string; status: string; unread: number }
interface MessageRow { id: string; account_id: string; folder_path: string; uid: number; moved_from: string | null }
interface QueuedMove { id: number; from_path: string | null; from_special: Special | null; to_path: string | null; to_special: Special | null; started_at: number | null }
interface AccountFolders { archive_path: string | null; trash_path: string | null; junk_path: string | null }

/**
 * Queue the mail-server changes for the threads a step (or its undo) changed, in the step's transaction: \Seen for the
 * threads it took from unread to read, then the moves for Done, Bin and undo. `direction` is 'apply' for an action or a
 * redo and 'undo' for an undo. Returns the accounts whose queue changed, for the engine to wake.
 */
export function queueMailChanges(db: DB, touched: Touched, direction: 'apply' | 'undo'): Set<string> {
  const now = Date.now();
  const wake = new Set<string>();
  const threads = [...touched.statusBefore].map(([id, statusBefore]) => {
    const unreadBefore = touched.unreadBefore.get(id);
    if (unreadBefore === undefined) throw new Error(`reemail: the step noted thread ${id}'s status but not whether it was unread`);
    return { t: threadRow(db, id), statusBefore, unreadBefore };
  });
  for (const { t, unreadBefore } of threads) {
    if (unreadBefore && t.unread === 0 && queueSeenRows(db, t.id, now) > 0) wake.add(t.account_id);
  }
  for (const { t, statusBefore } of threads) {
    if (queueMoves(db, t, statusBefore, direction, now)) wake.add(t.account_id);
  }
  return wake;
}

/** Queue \Seen for a thread's mail from other people (a thread opened while unread). Returns whether anything was queued. */
/**
 * New mail brought a binned thread back to new mail (ingest, owner's call 2026-12-01: a reply to a binned conversation
 * is new again, as a reply to a Done one is): the mail Bin moved to Trash goes back where it came from, so the server
 * emptying its Trash never deletes it. Runs in ingest's transaction after the thread's status changed. Returns whether
 * the account's queue changed.
 */
export function queueOutOfBin(db: DB, threadId: string, now: number): boolean {
  const t = threadRow(db, threadId);
  if (t.status !== 'inbox') throw new Error(`reemail: thread ${threadId} left the Bin for ${t.status}, not new mail`);
  return queueMoves(db, t, 'trash', 'apply', now);
}

export function queueSeen(db: DB, threadId: string, now: number): boolean {
  return queueSeenRows(db, threadId, now) > 0;
}

function threadRow(db: DB, id: string): ThreadRow {
  const t = db.prepare('SELECT id, account_id, status, unread FROM threads WHERE id = ?').get(id) as ThreadRow | undefined;
  if (t === undefined) throw new Error(`reemail: thread ${id} changed in this step but is not stored`);
  return t;
}

function queueSeenRows(db: DB, threadId: string, now: number): number {
  const rows = db.prepare('SELECT id, account_id FROM messages WHERE thread_id = ? AND mine = 0 ORDER BY date, id').all(threadId) as { id: string; account_id: string }[];
  const insert = db.prepare(`INSERT INTO mail_changes (account_id, message_row, kind, attempts, last_error, started_at, created_at)
                             VALUES (?, ?, 'seen', 0, NULL, NULL, ?)`);
  for (const m of rows) insert.run(m.account_id, m.id, now);
  return rows.length;
}

/** Queues the moves for one thread's change of status. Returns whether the account's queue changed. */
function queueMoves(db: DB, t: ThreadRow, before: string, direction: 'apply' | 'undo', now: number): boolean {
  if (before === t.status) return false;
  const folders = db.prepare('SELECT archive_path, trash_path, junk_path FROM mail_accounts WHERE id = ?').get(t.account_id) as AccountFolders | undefined;
  if (folders === undefined) throw new Error(`reemail: mail account ${t.account_id} of thread ${t.id} is not stored`);
  const rows = db.prepare('SELECT id, account_id, folder_path, uid, moved_from FROM messages WHERE thread_id = ? ORDER BY date, id').all(t.id) as unknown as MessageRow[];
  if (before === 'spam' || t.status === 'spam') return queueSpamMoves(db, t, rows, folders, now);
  let changed = false;
  for (const m of rows) {
    const place = placeOf(db, m, folders);
    const movedByReemail = m.moved_from !== null;
    if (t.status === 'done' || t.status === 'trash') {
      const to: Special = t.status === 'done' ? 'archive' : 'trash';
      // From INBOX, or from the other one of Archive and Trash when reemail moved it there.
      if (place === 'inbox') {
        queueMove(db, m, IN_INBOX, IN[to], now);
        changed = true;
        db.prepare('UPDATE messages SET moved_from = ? WHERE id = ?').run(INBOX, m.id);
      } else if (place !== 'elsewhere' && place !== 'junk' && place !== to && movedByReemail) {
        queueMove(db, m, IN[place], IN[to], now);
        changed = true;
      }
    } else if (movedByReemail && ((before === 'trash' && place === 'trash') || (before === 'done' && direction === 'undo' && place === 'archive'))) {
      // To new mail or a bucket: back where it came from.
      queueMove(db, m, IN[place], { path: m.moved_from!, special: null }, now);
      changed = true;
      db.prepare('UPDATE messages SET moved_from = NULL WHERE id = ?').run(m.id);
    }
  }
  return changed;
}

/**
 * Not spam (out of spam to new mail) moves the thread's mail in Junk to INBOX; its undo (back to spam) moves the mail
 * Not spam moved back to Junk. A spam thread changes status no other way: actions other than Not spam refuse it.
 */
function queueSpamMoves(db: DB, t: ThreadRow, rows: MessageRow[], folders: AccountFolders, now: number): boolean {
  const junk = folders.junk_path;
  // Spam is found only in the Junk folder, so an account with spam has one; without one there is nothing to move.
  if (junk === null) return false;
  let changed = false;
  for (const m of rows) {
    const place = placeOf(db, m, folders);
    if (t.status !== 'spam' && place === 'junk') {
      queueMove(db, m, { path: junk, special: null }, IN_INBOX, now);
      db.prepare('UPDATE messages SET moved_from = ? WHERE id = ?').run(junk, m.id);
      changed = true;
    } else if (t.status === 'spam' && place === 'inbox' && m.moved_from === junk) {
      queueMove(db, m, IN_INBOX, { path: junk, special: null }, now);
      db.prepare('UPDATE messages SET moved_from = NULL WHERE id = ?').run(m.id);
      changed = true;
    }
  }
  return changed;
}

/**
 * Where a message will be once the moves queued for it are made. Without a queued move it is where it was last seen,
 * unless that is not confirmed (uid 0: a reply not yet seen in Sent, or a move the server did not say the result of).
 */
function placeOf(db: DB, m: MessageRow, folders: AccountFolders): Place {
  const latest = latestMove(db, m.id);
  if (latest !== undefined) return latest.to_special ?? (latest.to_path === INBOX ? 'inbox' : latest.to_path === folders.junk_path ? 'junk' : 'elsewhere');
  if (m.uid === 0) return 'elsewhere';
  if (m.folder_path === INBOX) return 'inbox';
  if (m.folder_path === folders.junk_path) return 'junk';
  if (m.folder_path === folders.archive_path) return 'archive';
  if (m.folder_path === folders.trash_path) return 'trash';
  return 'elsewhere';
}

/** The latest queued move of a message, or undefined when none is queued (the common case). */
function latestMove(db: DB, messageRow: string): QueuedMove | undefined {
  return db.prepare(`SELECT id, from_path, from_special, to_path, to_special, started_at FROM mail_changes
                     WHERE message_row = ? AND kind = 'move' ORDER BY id DESC LIMIT 1`).get(messageRow) as QueuedMove | undefined;
}

const sameEnd = (a: End, b: { path: string | null; special: Special | null }) => a.path === b.path && a.special === b.special;

/** Queue a move, or drop the queued move it reverses when the engine has not started that one yet. */
function queueMove(db: DB, m: MessageRow, from: End, to: End, now: number): void {
  const latest = latestMove(db, m.id);
  if (latest !== undefined && latest.started_at === null
      && sameEnd(to, { path: latest.from_path, special: latest.from_special }) && sameEnd(from, { path: latest.to_path, special: latest.to_special })) {
    db.prepare('DELETE FROM mail_changes WHERE id = ?').run(latest.id);
    return;
  }
  db.prepare(`INSERT INTO mail_changes (account_id, message_row, kind, from_path, from_special, to_path, to_special, attempts, last_error, started_at, created_at)
              VALUES (?, ?, 'move', ?, ?, ?, ?, 0, NULL, NULL, ?)`).run(m.account_id, m.id, from.path, from.special, to.path, to.special, now);
}
