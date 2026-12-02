// Reading folders over IMAP. Every mailbox is opened read-only (EXAMINE) and message sources are fetched
// with BODY.PEEK, so syncing never changes anything on the mail server. reemail changes the server in two
// places only: filing a copy of a sent reply in Sent (`SentFolder.append` at the bottom of this file), and the
// changes Done, Bin, undo and reading queue: moving a thread's mail to Archive or Trash and back, and \Seen (changes.ts).
import type { ImapFlow, ListResponse, MailboxLockObject, MailboxObject } from 'imapflow';
import type { DB } from '../db.ts';
import { tx } from '../db.ts';
import { userFacing } from './connect.ts';
import type { AccountRow } from './connect.ts';
import { forgetGoneSpam, ingestMessages } from './ingest.ts';
import type { FetchedMessage, FolderRole, IngestMode, IngestResult } from './ingest.ts';
import { readMessage } from './parse.ts';

const DAY = 24 * 60 * 60 * 1000;
/** How far back the first pass over Sent reaches, so threads show your recent replies. */
export const SENT_HISTORY_DAYS = 90;
/** At most this many messages per fetch and per database transaction. */
export const BATCH_MESSAGES = 50;
/** At most this many bytes of message source per fetch, so a run of large attachments cannot exhaust memory. */
export const BATCH_BYTES = 8 * 1024 * 1024;
const SIZE_CHUNK = 1000;

export type { FolderRole };

/** Opens a mailbox with EXAMINE. This is the only way the engine opens mailboxes. */
export async function examine(client: ImapFlow, path: string): Promise<{ lock: MailboxLockObject; box: MailboxObject }> {
  const lock = await client.getMailboxLock(path, { readOnly: true });
  const box = client.mailbox;
  if (box === false) {
    lock.release();
    throw new Error(`reemail: mailbox ${path} did not open`);
  }
  return { lock, box };
}

const SENT_NAMES = ['Sent', 'Sent Items', 'Sent Messages', 'Sent Mail', 'INBOX.Sent', 'INBOX/Sent', 'INBOX.Sent Items', 'INBOX.Sent Messages'];

/** The Sent folder among the account's folders (from LIST): the one flagged \Sent, else one with a common name. */
export function findSentPath(folders: ListResponse[]): string {
  const flagged = folders.filter(f => f.specialUse === '\\Sent');
  const best = flagged.find(f => f.specialUseSource === 'extension') ?? flagged[0];
  if (best) return best.path;
  for (const name of SENT_NAMES) {
    const hit = folders.find(f => f.path.toLowerCase() === name.toLowerCase());
    if (hit) return hit.path;
  }
  throw userFacing("Can't find a Sent folder on this account, so replies sent from reemail can't be filed there.");
}

const selectable = (folders: ListResponse[]) => folders.filter(f => !f.flags.has('\\Noselect') && !f.flags.has('\\NonExistent'));

/** Common names of a spam folder, best first (compared without case). */
const JUNK_PATHS = ['junk', 'spam', 'junk e-mail', 'junk email', 'bulk mail', 'inbox.junk', 'inbox.spam', 'inbox/junk', 'inbox/spam'];

/**
 * The Junk (spam) folder among the account's folders (from LIST): the one the server flags \Junk, else one with a
 * common name. Null when the server has none, a documented outcome: Check spam then says so, and reemail never makes one.
 */
export function junkFolderOrNull(folders: ListResponse[]): string | null {
  const open = selectable(folders);
  const flagged = open.find(f => f.specialUse === '\\Junk' && f.specialUseSource === 'extension') ?? open.find(f => f.specialUse === '\\Junk');
  if (flagged) return flagged.path;
  for (const path of JUNK_PATHS) {
    const named = open.find(f => f.path.toLowerCase() === path);
    if (named) return named.path;
  }
  return null;
}

/** A folder the owner can switch on for an account. label: its path for people, without a leading INBOX. */
export interface SwitchableFolder { path: string; label: string }

/**
 * The folders the owner can switch on for an account: every one that can be opened, except INBOX (always read), Sent
 * (read as your own mail), Junk (Check spam shows it), Drafts (not mail anyone sent) and All Mail (a copy of every
 * email, your sent mail too).
 */
export function switchableFolders(folders: ListResponse[], sentPath: string, junkPath: string | null): SwitchableFolder[] {
  return selectable(folders)
    .filter(f => f.path.toUpperCase() !== 'INBOX' && f.path !== sentPath && f.path !== junkPath
      && f.specialUse !== '\\Drafts' && f.specialUse !== '\\All' && f.specialUse !== '\\Sent' && f.specialUse !== '\\Junk')
    .map(f => {
      const parts = f.delimiter ? f.path.split(f.delimiter) : [f.path];
      if (parts.length > 1 && parts[0]!.toUpperCase() === 'INBOX') parts.shift();
      return { path: f.path, label: parts.join(' / ') };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** Progress through a first pass, kept in memory so a dropped connection resumes where it stopped. */
export interface PassProgress { uidvalidity: number; lastUid: number }

export interface FolderSyncContext {
  db: DB;
  account: AccountRow;
  /** Resume points of unfinished first passes, by folder path. */
  progress: Map<string, PassProgress>;
  /** True once the account is being stopped: nothing more may be written. */
  stopped(): boolean;
  /** Called after every stored batch, outside the transaction. */
  onBatch(result: IngestResult): void;
  log(line: string): void;
}

interface FolderSyncRow { uidvalidity: number; last_uid: number }

/** Brings one folder up to date: a first pass if it was never read or its UIDVALIDITY changed, else only new UIDs. */
export async function syncFolder(client: ImapFlow, ctx: FolderSyncContext, path: string, role: FolderRole): Promise<void> {
  const { lock, box } = await examine(client, path);
  try {
    const uidvalidity = Number(box.uidValidity);
    if (!Number.isInteger(box.uidNext) || box.uidNext < 1) throw new Error(`reemail: ${path} did not report UIDNEXT`);
    const state = ctx.db.prepare('SELECT uidvalidity, last_uid FROM folder_sync WHERE account_id = ? AND path = ?')
      .get(ctx.account.id, path) as FolderSyncRow | undefined;
    const mode: IngestMode = state && state.uidvalidity === uidvalidity ? 'live' : 'initial';
    const label = role === 'sent' ? 'Sent' : path;

    let uids: number[];
    if (mode === 'live') {
      // Always search: when the mailbox is already open (idling on INBOX) its UIDNEXT is from the original EXAMINE.
      const last = state!.last_uid;
      uids = (await searchUids(client, { uid: `${last + 1}:*` }, path)).filter(u => u > last);
    } else {
      const query = role === 'sent' ? { since: new Date(Date.now() - SENT_HISTORY_DAYS * DAY) } : { all: true };
      const resume = ctx.progress.get(path);
      const after = resume && resume.uidvalidity === uidvalidity ? resume.lastUid : 0;
      uids = (await searchUids(client, query, path)).filter(u => u > after);
      if (after === 0) ctx.log(`${ctx.account.email}: ${label} first pass, ${uids.length} message${uids.length === 1 ? '' : 's'}`);
    }
    uids.sort((a, b) => a - b);

    const batches = await planBatches(client, uids);
    let done = 0;
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i]!;
      const fetched = await fetchBatch(client, ctx, batch, path, role, uidvalidity);
      if (ctx.stopped()) return;
      const lastUid = batch[batch.length - 1]!;
      const isLast = i === batches.length - 1;
      const result = tx(ctx.db, () => {
        const r = ingestMessages(ctx.db, ctx.account, fetched, mode, Date.now());
        if (mode === 'live') saveFolderState(ctx.db, ctx.account.id, path, role, uidvalidity, lastUid);
        else if (isLast) saveFolderState(ctx.db, ctx.account.id, path, role, uidvalidity, Math.max(lastUid, box.uidNext - 1));
        return r;
      });
      if (mode === 'initial') ctx.progress.set(path, { uidvalidity, lastUid });
      done += batch.length;
      ctx.onBatch(result);
      if (mode === 'initial') ctx.log(`${ctx.account.email}: ${label} ${done}/${uids.length}`);
      else if (result.stored > 0) ctx.log(`${ctx.account.email}: ${label} ${result.stored} new`);
    }
    if (mode === 'initial') {
      // Nothing to fetch still marks the pass as done, from the folder's next UID on.
      if (batches.length === 0) saveFolderState(ctx.db, ctx.account.id, path, role, uidvalidity, box.uidNext - 1);
      ctx.progress.delete(path);
    }
    if (role === 'junk') {
      // Spam the server has emptied out of Junk, or another mail client deleted or moved, leaves Check spam.
      const present = new Set(await searchUids(client, { all: true }, path));
      if (ctx.stopped()) return;
      const gone = tx(ctx.db, () => forgetGoneSpam(ctx.db, ctx.account, path, uidvalidity, present));
      if (gone.length > 0) {
        ctx.log(`${ctx.account.email}: ${gone.length} spam email${gone.length === 1 ? '' : 's'} no longer in ${path}`);
        ctx.onBatch({ threadIds: gone, arrivals: [], stored: 0, changesQueued: false });
      }
    }
  } finally {
    lock.release();
  }
}

function saveFolderState(db: DB, accountId: string, path: string, role: FolderRole, uidvalidity: number, lastUid: number): void {
  db.prepare(`INSERT INTO folder_sync (account_id, path, role, uidvalidity, last_uid) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT (account_id, path) DO UPDATE SET role = excluded.role, uidvalidity = excluded.uidvalidity, last_uid = excluded.last_uid`)
    .run(accountId, path, role, uidvalidity, lastUid);
}

export async function searchUids(client: ImapFlow, query: Parameters<ImapFlow['search']>[0], path: string): Promise<number[]> {
  const found = await client.search(query, { uid: true });
  if (!Array.isArray(found)) throw new Error(`reemail: the server refused a search in ${path}`);
  return found;
}

/** Groups UIDs into fetches of at most BATCH_MESSAGES messages and BATCH_BYTES of source (a larger message goes alone). */
async function planBatches(client: ImapFlow, uids: number[]): Promise<number[][]> {
  const sizes = new Map<number, number>();
  for (let i = 0; i < uids.length; i += SIZE_CHUNK) {
    for (const msg of await client.fetchAll(uids.slice(i, i + SIZE_CHUNK), { uid: true, size: true }, { uid: true })) {
      if (msg.size === undefined) throw new Error(`reemail: the server sent no size for UID ${msg.uid}`);
      sizes.set(msg.uid, msg.size);
    }
  }
  const batches: number[][] = [];
  let current: number[] = [];
  let bytes = 0;
  for (const uid of uids) {
    // A message removed from the server since the search has no size; messages that disappear are ignored.
    const size = sizes.get(uid);
    if (size === undefined) continue;
    if (current.length > 0 && (current.length >= BATCH_MESSAGES || bytes + size > BATCH_BYTES)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(uid);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** A message the parser cannot read is stored as it arrived (readMessage) and logged; it never stops the sync. */
async function fetchBatch(client: ImapFlow, ctx: FolderSyncContext, uids: number[], path: string, role: FolderRole, uidvalidity: number): Promise<FetchedMessage[]> {
  const raw = await client.fetchAll(uids, { uid: true, flags: true, internalDate: true, source: true }, { uid: true });
  raw.sort((a, b) => a.uid - b.uid);
  const out: FetchedMessage[] = [];
  for (const msg of raw) {
    if (!msg.source) throw new Error(`reemail: the server sent no source for UID ${msg.uid} in ${path}`);
    if (!msg.flags) throw new Error(`reemail: the server sent no flags for UID ${msg.uid} in ${path}`);
    if (msg.internalDate === undefined) throw new Error(`reemail: the server sent no INTERNALDATE for UID ${msg.uid} in ${path}`);
    const parsed = await readMessage(msg.source, reason => ctx.log(`${ctx.account.email}: couldn't read UID ${msg.uid} in ${path} (${reason}); stored as it arrived`));
    out.push({ parsed, folderPath: path, role, uidvalidity, uid: msg.uid, seen: msg.flags.has('\\Seen'), receivedAt: new Date(msg.internalDate).getTime() });
  }
  return out;
}

// ───────────── the copy of a sent reply in Sent ─────────────

/** What filing a sent reply needs from the Sent folder. Tests use a double. */
export interface SentFolder {
  /** Whether a message with this Message-ID header (without angle brackets) is in the folder. */
  has(messageId: string): Promise<boolean>;
  append(raw: Buffer): Promise<void>;
}

/** Makes sure the reply is in Sent: some servers file mail sent over SMTP there themselves, so look first. */
export async function ensureSentCopy(folder: SentFolder, messageId: string, raw: Buffer): Promise<'found' | 'appended'> {
  if (await folder.has(messageId)) return 'found';
  await folder.append(raw);
  return 'appended';
}

export function imapSentFolder(client: ImapFlow, path: string): SentFolder {
  return {
    async has(messageId) {
      const { lock } = await examine(client, path);
      try {
        return (await searchUids(client, { header: { 'message-id': `<${messageId}>` } }, path)).length > 0;
      } finally {
        lock.release();
      }
    },
    async append(raw) {
      const result = await client.append(path, raw, ['\\Seen']);
      if (result === false) throw userFacing(`The mail server refused to file your reply in ${path}.`);
    },
  };
}
