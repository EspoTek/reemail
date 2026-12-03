// Changes on the mail server for the sorting done in reemail: Done moves a thread's INBOX mail to the account's Archive
// folder, Bin moves it to the Trash folder, Not spam moves spam from the Junk folder to INBOX, undo (and taking a thread
// out of Bin) moves it back, and reading a thread sets \Seen on its mail. The core queues them in mail_changes (src/state/mailchanges.ts); this makes them, in order, on
// the account's own connection. Besides filing replies in Sent, this is the only code that changes the mail server, and
// the read-only guard test holds it to two calls, each by UID, each with the folder opened read-write only for that
// call: ImapFlow's messageMove, and messageFlagsAdd with \Seen.
//
// A change acts on every copy of the email in the folder. One email can arrive twice: sent to you with another of
// your addresses in Cc, both delivering to this mailbox, it is two copies with one Message-ID, and reemail stores it
// once. Moving only the stored copy left the other behind in INBOX after Done (the owner, 2026-12-03).
//
// What messageMove sends (checked in imapflow 2.12, dist/esm/commands/: move.js and the EXPUNGE command): UID MOVE when the
// server has MOVE. Without MOVE it emulates one with UID COPY, UID STORE +FLAGS (\Deleted), then UID EXPUNGE of
// just that message when the server has UIDPLUS, but a plain EXPUNGE without UIDPLUS, which would also remove
// every message someone marked deleted in another mail client. So a move on a server with neither is refused up front.
// What messageFlagsAdd sends (store.js): UID STORE <uids> +FLAGS (\Seen), which only adds that flag on any server.
import type { ImapFlow, ListResponse } from 'imapflow';
import type { DB } from '../db.ts';
import { tx } from '../db.ts';
import { describeError, orRefusal } from './connect.ts';
import type { AccountRow } from './connect.ts';
import { examine, searchUids } from './sync.ts';

export const NO_ARCHIVE = 'There is no Archive folder on this server, so Done cannot archive.';
export const NO_TRASH = 'There is no Trash folder on this server, so Bin cannot move mail there.';
export const NO_SAFE_MOVE = "This mail server supports neither MOVE nor UIDPLUS, so reemail can't safely move mail there for Done or Bin.";

type Special = 'archive' | 'trash';
const NO_FOLDER: Record<Special, string> = { archive: NO_ARCHIVE, trash: NO_TRASH };

const selectable = (folders: ListResponse[]) => folders.filter(f => !f.flags.has('\\Noselect') && !f.flags.has('\\NonExistent'));

/**
 * The Archive folder among the account's folders (from LIST): the one the server flags \Archive, else a top-level
 * folder named Archive. Null when the server has neither, a documented outcome: reemail never creates one.
 */
export function archiveFolderOrNull(folders: ListResponse[]): string | null {
  const open = selectable(folders);
  const flagged = open.find(f => f.specialUse === '\\Archive' && f.specialUseSource === 'extension');
  if (flagged) return flagged.path;
  const named = open.find(f => f.parent.length === 0 && f.path.toLowerCase() === 'archive');
  return named ? named.path : null;
}

/** Common names of a Trash folder, best first (compared without case). */
const TRASH_PATHS = ['trash', 'deleted items', 'deleted messages', 'bin', 'inbox.trash', 'inbox/trash'];

/**
 * The Trash folder among the account's folders (from LIST): the one the server flags \Trash, else a top-level folder
 * named Trash, Deleted Items, Deleted Messages or Bin, else INBOX.Trash or INBOX/Trash. Null when the server has none,
 * a documented outcome: reemail never creates one.
 */
export function trashFolderOrNull(folders: ListResponse[]): string | null {
  const open = selectable(folders);
  const flagged = open.find(f => f.specialUse === '\\Trash' && f.specialUseSource === 'extension');
  if (flagged) return flagged.path;
  for (const path of TRASH_PATHS) {
    const named = open.find(f => f.path.toLowerCase() === path);
    if (named) return named.path;
  }
  return null;
}

/**
 * Whether messageMove can move by UID without a plain EXPUNGE: the server has MOVE or UIDPLUS. This mirrors
 * ImapFlow's own test, which also counts both as present in an IMAP4rev2 session.
 */
export function canMoveSafely(client: ImapFlow): boolean {
  const caps = client.capabilities;
  const rev2 = client.enabled.has('IMAP4REV2') || (caps.has('IMAP4rev2') && !caps.has('IMAP4rev1'));
  return rev2 || caps.has('MOVE') || caps.has('UIDPLUS');
}

interface QueuedChange {
  id: number;
  message_row: string;
  kind: 'move' | 'seen';
  from_path: string | null;
  from_special: Special | null;
  to_path: string | null;
  to_special: Special | null;
}
interface StoredMessage { folder_path: string; uidvalidity: number; uid: number; message_id: string }
interface Location { uidvalidity: number; uid: number }

function head(db: DB, accountId: string): QueuedChange | undefined {
  return db.prepare(`SELECT id, message_row, kind, from_path, from_special, to_path, to_special FROM mail_changes
                     WHERE account_id = ? ORDER BY id LIMIT 1`).get(accountId) as QueuedChange | undefined;
}

function storedMessage(db: DB, change: QueuedChange): StoredMessage {
  const msg = db.prepare('SELECT folder_path, uidvalidity, uid, message_id FROM messages WHERE id = ?').get(change.message_row) as StoredMessage | undefined;
  if (msg === undefined) throw new Error(`reemail: queued change ${change.id} names message ${change.message_row}, which is not stored`);
  return msg;
}

/** Records a failed attempt on the change at the head of the queue (it keeps its place) and returns what the account shows. */
function stuck(db: DB, change: QueuedChange, reason: string, shown: string): string {
  db.prepare('UPDATE mail_changes SET attempts = attempts + 1, last_error = ? WHERE id = ?').run(reason, change.id);
  return shown;
}

/** What changes of the same sort as this one do, as words, and which queued changes are of that sort. */
function sortOf(change: QueuedChange): { what: string; where: string; args: string[] } {
  if (change.kind === 'seen') return { what: 'marked as read on the mail server', where: "kind = 'seen'", args: [] };
  if (change.to_special !== null) {
    return { what: change.to_special === 'archive' ? 'archived' : 'moved to the trash', where: "kind = 'move' AND to_special = ?", args: [change.to_special] };
  }
  if (change.from_special === null) {
    // Between two named folders: Not spam (Junk to INBOX) and its undo (INBOX back to Junk).
    if (change.to_path === 'INBOX') return { what: 'moved out of spam', where: "kind = 'move' AND from_special IS NULL AND to_path = 'INBOX'", args: [] };
    return { what: 'moved back to spam', where: "kind = 'move' AND from_path = 'INBOX' AND to_path IS NOT NULL", args: [] };
  }
  return { what: `moved back from the ${change.from_special}`, where: "kind = 'move' AND to_path IS NOT NULL AND from_special = ?", args: [change.from_special] };
}

/** A change failed: it stays at the head of the queue, and the account says how many emails are waiting on changes like it. */
function failed(db: DB, account: AccountRow, change: QueuedChange, err: unknown): string {
  const reason = describeError(err, 'IMAP', account.imap_host, account.imap_port);
  const sort = sortOf(change);
  const { n } = db.prepare(`SELECT COUNT(DISTINCT message_row) AS n FROM mail_changes WHERE account_id = ? AND ${sort.where}`)
    .get(account.id, ...sort.args) as { n: number };
  return stuck(db, change, reason, `${n} email${n === 1 ? '' : 's'} could not be ${sort.what}: ${reason}`);
}

/**
 * The account's Archive or Trash folder: the one found at connect, else looked for again, in case one was made in
 * another mail client since. Null when there is none, a documented outcome: the change waits until there is one.
 */
async function specialFolderOrNull(client: ImapFlow, db: DB, accountId: string, which: Special): Promise<string | null> {
  const column = which === 'archive' ? 'archive_path' : 'trash_path';
  const stored = db.prepare(`SELECT ${column} AS path FROM mail_accounts WHERE id = ?`).get(accountId) as { path: string | null } | undefined;
  if (stored === undefined) throw new Error(`reemail: mail account ${accountId} not found`);
  if (stored.path !== null) return stored.path;
  const found = (which === 'archive' ? archiveFolderOrNull : trashFolderOrNull)(await client.list());
  if (found !== null) db.prepare(`UPDATE mail_accounts SET ${column} = ? WHERE id = ?`).run(found, accountId);
  return found;
}

/** One end of a queued move as a folder path: the named folder, or the account's Archive or Trash folder (null when it has none). */
async function endOrNull(client: ImapFlow, db: DB, accountId: string, path: string | null, special: Special | null): Promise<string | null> {
  if (special !== null) return await specialFolderOrNull(client, db, accountId, special);
  if (path === null) throw new Error('reemail: a queued move has an end with neither a folder nor a special folder');
  return path;
}

/**
 * Makes the account's queued changes in order. Returns null once the queue is empty, or, when a change fails, the
 * sentence the account shows until it succeeds; the failed change stays at the head of the queue for the next try.
 */
export async function makeChanges(client: ImapFlow, db: DB, account: AccountRow, log: (line: string) => void): Promise<string | null> {
  for (let change = head(db, account.id); change !== undefined; change = head(db, account.id)) {
    if (change.kind === 'seen') {
      try {
        await markSeen(client, db, account, change, log);
      } catch (err) {
        return failed(db, account, change, err);
      }
      continue;
    }
    const source = await endOrNull(client, db, account.id, change.from_path, change.from_special);
    if (source === null) return stuck(db, change, NO_FOLDER[change.from_special!], NO_FOLDER[change.from_special!]);
    const target = await endOrNull(client, db, account.id, change.to_path, change.to_special);
    if (target === null) return stuck(db, change, NO_FOLDER[change.to_special!], NO_FOLDER[change.to_special!]);
    if (!canMoveSafely(client)) return stuck(db, change, NO_SAFE_MOVE, NO_SAFE_MOVE);
    try {
      await moveOne(client, db, account, change, source, target, log);
    } catch (err) {
      return failed(db, account, change, err);
    }
  }
  return null;
}

/** Sets \Seen on a message's copies in the folder it is in now. A message no longer there was moved or deleted elsewhere: not an error. */
async function markSeen(client: ImapFlow, db: DB, account: AccountRow, change: QueuedChange, log: (line: string) => void): Promise<void> {
  const msg = storedMessage(db, change);
  let marked = 0;
  // SELECT (read-write), held only while this one message is flagged. The INBOX sync that follows EXAMINEs INBOX again.
  const lock = await client.getMailboxLock(msg.folder_path);
  try {
    const box = client.mailbox;
    if (box === false) throw new Error(`reemail: mailbox ${msg.folder_path} did not open`);
    const copies = await copiesIn(client, msg.folder_path, Number(box.uidValidity), msg);
    if (copies !== null) {
      await orRefusal(client, () => client.messageFlagsAdd(uidSet(copies.uids), ['\\Seen'], { uid: true }));
      marked = copies.uids.length;
    }
  } finally {
    lock.release();
  }
  db.prepare('DELETE FROM mail_changes WHERE id = ?').run(change.id);
  log(marked > 0
    ? `${account.email}: marked a message as read in ${msg.folder_path}${copiesNote(marked)}`
    : `${account.email}: a message to mark as read is no longer in ${msg.folder_path}; left as it is`);
}

async function moveOne(client: ImapFlow, db: DB, account: AccountRow, move: QueuedChange, source: string, target: string, log: (line: string) => void): Promise<void> {
  const msg = storedMessage(db, move);
  const done = (location: { path: string; at: Location } | null): void => {
    tx(db, () => {
      if (location !== null) {
        db.prepare('UPDATE messages SET folder_path = ?, uidvalidity = ?, uid = ? WHERE id = ?')
          .run(location.path, location.at.uidvalidity, location.at.uid, move.message_row);
      }
      db.prepare('DELETE FROM mail_changes WHERE id = ?').run(move.id);
    });
  };

  if (msg.folder_path === target && msg.uid > 0) {
    // The INBOX sync already found it there: undo's move was made but not recorded, or another mail client moved it.
    done(null);
    log(`${account.email}: a message is already in ${target}`);
    return;
  }

  let moved: Location | null = null;
  let copiesMoved = 0;
  // SELECT (read-write), held only while this one message moves. The INBOX sync that follows EXAMINEs INBOX again.
  const lock = await client.getMailboxLock(source);
  try {
    const box = client.mailbox;
    if (box === false) throw new Error(`reemail: mailbox ${source} did not open`);
    const copies = await copiesIn(client, source, Number(box.uidValidity), msg);
    if (copies !== null) {
      // Undo may have taken this move back while the folder opened; once marked as started it no longer can.
      const marked = db.prepare('UPDATE mail_changes SET started_at = COALESCE(started_at, ?) WHERE id = ?').run(Date.now(), move.id);
      if (marked.changes === 0) {
        log(`${account.email}: a move to ${target} was taken back before it was made`);
        return;
      }
      const result = await orRefusal(client, () => client.messageMove(uidSet(copies.uids), target, { uid: true }));
      copiesMoved = copies.uids.length;
      const newUid = result.uidMap?.get(copies.uid);
      if (newUid !== undefined && result.uidValidity !== undefined) moved = { uidvalidity: Number(result.uidValidity), uid: newUid };
    }
  } finally {
    lock.release();
  }

  // No new UID from the server (or the message had already left the source): look for it in the target.
  moved ??= await findByMessageId(client, target, msg.message_id);
  if (moved !== null) {
    done({ path: target, at: moved });
    log(`${account.email}: ${copiesMoved > 0 ? 'moved a message' : 'found a message already moved'} from ${source} to ${target}${copiesNote(copiesMoved)}`);
  } else if (copiesMoved > 0) {
    // Moved, but the server did not say its new UID and it has no Message-ID header to find it by. uid 0 marks
    // its place in the target as unconfirmed, as for a sent reply; the next sync that sees it records where it is.
    done({ path: target, at: { uidvalidity: 0, uid: 0 } });
    log(`${account.email}: moved a message from ${source} to ${target}; the server did not say where it is now`);
  } else {
    // Moved or deleted in another mail client: nothing to move, and not an error.
    done(null);
    log(`${account.email}: a message to move from ${source} to ${target} is no longer in ${source}; left as it is`);
  }
}

/** A message's copies in a folder: `uids` all of them, and `uid` the one its row follows to wherever it is moved. */
interface Copies { uid: number; uids: number[] }

/**
 * The message's copies in the open folder: every one with its Message-ID, and the stored UID if it is still there.
 * The row follows the stored copy, else the oldest one found. Null when none is there.
 */
async function copiesIn(client: ImapFlow, path: string, uidvalidity: number, msg: StoredMessage): Promise<Copies | null> {
  const hits = await searchUids(client, { header: { 'message-id': `<${msg.message_id}>` } }, path);
  // Mail without a Message-ID header (reemail made one up for it) is found only by its stored UID.
  const storedHere = msg.folder_path === path && msg.uidvalidity === uidvalidity && msg.uid > 0 &&
    (hits.includes(msg.uid) || (await searchUids(client, { uid: String(msg.uid) }, path)).includes(msg.uid));
  const uids = [...new Set(storedHere ? [msg.uid, ...hits] : hits)].sort((a, b) => a - b);
  if (uids.length === 0) return null;
  return { uid: storedHere ? msg.uid : uids[0]!, uids };
}

/** UIDs as an IMAP sequence set. */
const uidSet = (uids: number[]): string => uids.join(',');

/** How many copies of the email a change acted on, for the log, when there was more than one. */
const copiesNote = (n: number): string => (n > 1 ? ` (${n} copies of it)` : '');

/** Where a message with this Message-ID is in a folder (the newest copy), or null when it is not there. Opens the folder read-only. */
async function findByMessageId(client: ImapFlow, path: string, messageId: string): Promise<Location | null> {
  const { lock, box } = await examine(client, path);
  try {
    const hits = await searchUids(client, { header: { 'message-id': `<${messageId}>` } }, path);
    return hits.length > 0 ? { uidvalidity: Number(box.uidValidity), uid: Math.max(...hits) } : null;
  } finally {
    lock.release();
  }
}
