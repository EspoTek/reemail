// One mail account kept in sync: a single IMAP connection that catches up, then idles on INBOX, checks Sent every
// 10 minutes and the folders the owner switched on and Junk every 2 minutes, files sent replies in Sent, makes the
// changes on the server that Done, Bin, Not spam, undo and reading queued (moves to Archive and Trash and back, out of
// Junk and back, \Seen), and reconnects with backoff when anything fails.
import type { ConnectionOptions } from 'node:tls';
import type { ImapFlow } from 'imapflow';
import type { DB } from '../db.ts';
import type { MailEngineEvents } from '../types.ts';
import { accountServers, describeError, imapClient, loadAccount, userFacing } from './connect.ts';
import type { AccountRow } from './connect.ts';
import type { IngestResult } from './ingest.ts';
import { ensureSentCopy, findSentPath, imapSentFolder, junkFolderOrNull, switchableFolders, syncFolder } from './sync.ts';
import type { SwitchableFolder } from './sync.ts';
import { archiveFolderOrNull, makeChanges, trashFolderOrNull } from './changes.ts';
import type { PassProgress } from './sync.ts';
import { reparseBatch } from './reparse.ts';
import { readSource } from './source.ts';
import type { StoredLocation } from './source.ts';
import { searchFolders } from './found.ts';
import type { FoundHit } from './found.ts';

const SENT_CHECK_MS = 10 * 60_000;
/** How often the folders the owner switched on, and Junk, are checked: a server rule files mail there without INBOX hearing of it. */
const FOLDER_CHECK_MS = 2 * 60_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const CONNECT_TIMEOUT_MS = 30_000;
const STABLE_MS = 60_000;
/** How long a read whose connection died under it waits for the next connection (after a drop it reconnects in a second). */
const RECONNECT_WAIT_MS = 30_000;

export interface RunnerContext {
  db: DB;
  secretKey: Buffer;
  tls: ConnectionOptions;
  /** See imapClient. */
  imapSilenceMs: number;
  events: MailEngineEvents;
  log(line: string): void;
}

interface Pending { inbox: boolean; sent: boolean; folders: boolean; copies: boolean; changes: boolean; reparse: boolean }
const NOTHING: Pending = { inbox: false, sent: false, folders: false, copies: false, changes: false, reparse: false };

export class AccountRunner {
  readonly accountId: string;
  private readonly ctx: RunnerContext;
  private stopped = false;
  private loop: Promise<void> | null = null;
  private client: ImapFlow | null = null;
  private pending: Pending = { ...NOTHING };
  private wakeWorker: (() => void) | null = null;
  private wakeBackoff: (() => void) | null = null;
  private copyTimer: NodeJS.Timeout | null = null;
  /** While a queued change fails: what the account shows, and when the queue is tried again (backoff as for connecting). */
  private changeError: string | null = null;
  private changeTimer: NodeJS.Timeout | null = null;
  private changeDelay = BACKOFF_MIN_MS;
  private readonly progress = new Map<string, PassProgress>();
  /** Reads waiting for the next connection: each is given its client once connected, or null when the runner stops. */
  private readonly connectWaiters = new Set<(client: ImapFlow | null) => void>();

  constructor(ctx: RunnerContext, accountId: string) {
    this.ctx = ctx;
    this.accountId = accountId;
  }

  start(): void {
    if (this.loop) throw new Error(`reemail: account ${this.accountId} is already running`);
    this.loop = this.run();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.copyTimer) clearTimeout(this.copyTimer);
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.client?.close();
    this.wakeWorker?.();
    this.wakeBackoff?.();
    this.connected(null);
    await this.loop;
  }

  /** A reply was sent from this account: look for it in Sent at `dueAt`. */
  scheduleCopy(dueAt: number): void {
    if (this.stopped) return;
    if (this.copyTimer) clearTimeout(this.copyTimer);
    this.copyTimer = setTimeout(() => this.request('copies'), Math.max(0, dueAt - Date.now()));
  }

  /** An action or undo queued changes for this account's mail server: make them now. */
  changesQueued(): void {
    if (this.stopped) return;
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.changeTimer = null;
    this.request('changes');
  }

  /**
   * A message's source, read over this account's live connection (read-only): 'gone' when it is no longer on the
   * server where it was seen, 'offline' when the account is not connected right now.
   */
  fetchSource(at: StoredLocation): Promise<Buffer | 'gone' | 'offline'> {
    return this.onConnection(client => readSource(client, at));
  }

  /** Older mail on the server that holds every word, over this account's live connection (read-only); see searchFolders. */
  searchFolders(words: string[]): Promise<FoundHit[] | 'offline'> {
    return this.onConnection(client => searchFolders(client, loadAccount(this.ctx.db, this.accountId), words));
  }

  /**
   * Runs a read on this account's live connection: 'offline' when the account is not connected right now. When the
   * connection dies under the read (the server stopped answering, see imapClient), it runs once more over the next
   * connection. Afterwards the connection goes back to INBOX, to idle there.
   */
  private async onConnection<T>(read: (client: ImapFlow) => Promise<T>): Promise<T | 'offline'> {
    const client = this.client;
    if (client === null || !client.usable) return 'offline';
    try {
      try {
        return await read(client);
      } catch (err) {
        if (client.usable) throw err;
        const next = await this.nextClient();
        if (next === null) return 'offline';
        return await read(next);
      }
    } finally {
      this.request('inbox');
    }
  }

  /**
   * The next connection, once it is connected; null when there is none within RECONNECT_WAIT_MS or the runner stops.
   * Asked for as soon as the connection before it closed, which is at least the backoff's second before it connects.
   */
  private async nextClient(): Promise<ImapFlow | null> {
    if (this.stopped) return null;
    return new Promise(resolve => {
      const done = (client: ImapFlow | null) => {
        clearTimeout(timer);
        this.connectWaiters.delete(done);
        resolve(client);
      };
      const timer = setTimeout(() => done(null), RECONNECT_WAIT_MS);
      this.connectWaiters.add(done);
    });
  }

  /** A connection is up (or, with null, the runner stopped): hands it to the reads waiting for one. */
  private connected(client: ImapFlow | null): void {
    for (const done of [...this.connectWaiters]) done(client);
  }

  /** The owner switched a folder on or off: read the switched-on folders now. */
  foldersChanged(): void {
    if (this.stopped) return;
    this.request('folders');
  }

  /** The folders the owner can switch on, from the server now; 'offline' when the account is not connected right now. */
  async listFolders(): Promise<SwitchableFolder[] | 'offline'> {
    const client = this.client;
    if (client === null || !client.usable) return 'offline';
    const account = loadAccount(this.ctx.db, this.accountId);
    if (account.sent_path === null) return 'offline';
    return switchableFolders(await client.list(), account.sent_path, account.junk_path);
  }

  private request(what: keyof Pending): void {
    this.pending[what] = true;
    this.wakeWorker?.();
  }

  private async run(): Promise<void> {
    let delay = BACKOFF_MIN_MS;
    while (!this.stopped) {
      const started = Date.now();
      const reachedOk = await this.session();
      if (this.stopped) return;
      // Start the backoff over after a connection that worked for a while, not after one that drops straight away.
      if (reachedOk && Date.now() - started > STABLE_MS) delay = BACKOFF_MIN_MS;
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, delay);
        this.wakeBackoff = () => { clearTimeout(timer); resolve(); };
      });
      this.wakeBackoff = null;
      delay = Math.min(delay * 2, BACKOFF_MAX_MS);
    }
  }

  /**
   * One connection, from connect to failure; says whether it got as far as being in sync. A connection
   * that was in sync and then dropped is retried once quietly before the account shows an error, so a
   * routine disconnect does not flash an error in the app. A failure before reaching sync is recorded.
   */
  private async session(): Promise<boolean> {
    const account = loadAccount(this.ctx.db, this.accountId);
    const imap = accountServers(account, this.ctx.secretKey).imap;
    const client = imapClient(imap, this.ctx.tls, CONNECT_TIMEOUT_MS, this.ctx.imapSilenceMs);
    this.client = client;
    let reachedOk = false;
    // Resolves with the error that ended the connection. The 'error' event must always have a listener.
    const ended = new Promise<Error>(resolve => {
      client.on('error', (err: Error) => resolve(err));
      client.on('close', () => resolve(userFacing(`The connection to the IMAP server ${imap.host} closed.`)));
    });
    client.on('exists', (event: { path: string; count: number; prevCount: number }) => {
      if (event.path === 'INBOX' && event.count > event.prevCount) this.request('inbox');
    });
    const sentTimer = setInterval(() => this.request('sent'), SENT_CHECK_MS);
    const folderTimer = setInterval(() => this.request('folders'), FOLDER_CHECK_MS);
    try {
      await client.connect();
      this.connected(client);
      // Only once connected, so an account that cannot connect stays on its error instead of flickering.
      if (account.last_sync_at === null) this.setState(account, 'syncing', null);
      const folders = await client.list();
      const sentPath = findSentPath(folders);
      const archivePath = archiveFolderOrNull(folders);
      const trashPath = trashFolderOrNull(folders);
      const junkPath = junkFolderOrNull(folders);
      if (sentPath !== account.sent_path || archivePath !== account.archive_path || trashPath !== account.trash_path || junkPath !== account.junk_path) {
        this.ctx.db.prepare('UPDATE mail_accounts SET sent_path = ?, archive_path = ?, trash_path = ?, junk_path = ? WHERE id = ?')
          .run(sentPath, archivePath, trashPath, junkPath, account.id);
      }
      const current = { ...account, sent_path: sentPath, archive_path: archivePath, trash_path: trashPath, junk_path: junkPath };
      this.pending = { inbox: true, sent: true, folders: true, copies: true, changes: true, reparse: true };
      // The worker's own failure is the session's result; so is the connection ending under it while it waits.
      const work = this.worker(client, current, () => { reachedOk = true; }).then(() => null, (err: unknown) => err);
      const failure = await Promise.race([ended, work]);
      if (failure === null || this.stopped) return reachedOk;
      const message = describeError(failure, 'IMAP', imap.host, imap.port);
      if (reachedOk) this.ctx.log(`${account.email}: disconnected (${message}); reconnecting`);
      else this.setState(current, 'error', message);
      return reachedOk;
    } catch (err) {
      if (this.stopped) return reachedOk;
      this.setState(account, 'error', describeError(err, 'IMAP', imap.host, imap.port));
      return reachedOk;
    } finally {
      clearInterval(sentTimer);
      clearInterval(folderTimer);
      this.client = null;
      client.close();
      this.wakeWorker?.();
    }
  }

  /** Runs the requested work one piece at a time until the session ends. INBOX goes last so the connection idles there. */
  private async worker(client: ImapFlow, account: AccountRow, onFirstPass: () => void): Promise<void> {
    let first = true;
    while (!this.stopped && this.client === client) {
      const p = this.pending;
      if (!p.inbox && !p.sent && !p.folders && !p.copies && !p.changes && !p.reparse) {
        await new Promise<void>(resolve => { this.wakeWorker = resolve; });
        this.wakeWorker = null;
        continue;
      }
      this.pending = { ...NOTHING };
      const sentPath = account.sent_path!;
      // Before the syncs, so the connection ends each pass back on INBOX, read-only, and idles there.
      if (p.changes) await this.makeChanges(client, account);
      let sent = p.sent;
      if (p.copies) sent = (await this.fileSentCopies(client, account, sentPath)) || sent;
      const folderCtx = {
        db: this.ctx.db,
        account,
        progress: this.progress,
        stopped: () => this.stopped || this.client !== client,
        onBatch: (r: IngestResult) => this.emit(account, r),
        log: this.ctx.log,
      };
      if (sent) await syncFolder(client, folderCtx, sentPath, 'sent');
      if (p.folders) await this.syncOtherFolders(client, account, folderCtx);
      // Mail stored by an older parser is read again one batch per pass once the account is in sync (not during the
      // first pass), so new mail and the queued changes get their turn between batches.
      if (p.reparse) {
        const more = first || await reparseBatch(client, {
          db: this.ctx.db, account, stopped: folderCtx.stopped, log: this.ctx.log,
          onThreads: ids => this.ctx.events.threadsChanged(account.user_id, ids),
        });
        if (more) this.request('reparse');
      }
      await syncFolder(client, folderCtx, 'INBOX', 'inbox');
      if (this.stopped || this.client !== client) return;
      this.setState(account, this.changeError === null ? 'ok' : 'error', this.changeError, Date.now());
      if (first) {
        first = false;
        onFirstPass();
        this.ctx.log(`${account.email}: in sync`);
      }
    }
  }

  /**
   * Reads the folders the owner switched on, then Junk. A switched-on folder that is no longer on the server (deleted
   * or renamed in another mail client) is switched off, and its mail already in reemail stays.
   */
  private async syncOtherFolders(client: ImapFlow, account: AccountRow, folderCtx: Parameters<typeof syncFolder>[1]): Promise<void> {
    const on = (this.ctx.db.prepare('SELECT path FROM account_folders WHERE account_id = ? ORDER BY path').all(account.id) as { path: string }[]).map(r => r.path);
    if (on.length > 0) {
      const there = new Set(switchableFolders(await client.list(), account.sent_path!, account.junk_path).map(f => f.path));
      for (const path of on) {
        if (folderCtx.stopped()) return;
        if (there.has(path)) {
          await syncFolder(client, folderCtx, path, 'folder');
        } else {
          this.ctx.db.prepare('DELETE FROM account_folders WHERE account_id = ? AND path = ?').run(account.id, path);
          this.ctx.db.prepare('DELETE FROM folder_sync WHERE account_id = ? AND path = ?').run(account.id, path);
          this.ctx.log(`${account.email}: the folder ${path} is no longer on the server, so it is switched off`);
          this.ctx.events.accountChanged(account.user_id, account.id);
        }
      }
    }
    if (account.junk_path !== null && !folderCtx.stopped()) await syncFolder(client, folderCtx, account.junk_path, 'junk');
  }

  /** Files every due reply in Sent unless the server already did. Returns whether any were handled. */
  private async fileSentCopies(client: ImapFlow, account: AccountRow, sentPath: string): Promise<boolean> {
    const accountId = account.id;
    const now = Date.now();
    const due = this.ctx.db.prepare('SELECT message_id, raw FROM sent_copies WHERE account_id = ? AND due_at <= ? ORDER BY due_at')
      .all(accountId, now) as { message_id: string; raw: Uint8Array }[];
    const folder = imapSentFolder(client, sentPath);
    for (const row of due) {
      const outcome = await ensureSentCopy(folder, row.message_id, Buffer.from(row.raw));
      this.ctx.db.prepare('DELETE FROM sent_copies WHERE account_id = ? AND message_id = ?').run(accountId, row.message_id);
      this.ctx.log(`${account.email}: reply ${outcome === 'found' ? 'already in Sent' : 'filed in Sent'}`);
    }
    const next = this.ctx.db.prepare('SELECT MIN(due_at) AS due_at FROM sent_copies WHERE account_id = ?').get(accountId) as { due_at: number | null };
    if (next.due_at !== null) this.scheduleCopy(next.due_at);
    return due.length > 0;
  }

  /** Works through the queued changes; while one fails the account shows why, and the queue is tried again with backoff. */
  private async makeChanges(client: ImapFlow, account: AccountRow): Promise<void> {
    this.changeError = await makeChanges(client, this.ctx.db, account, this.ctx.log);
    if (this.changeError === null) {
      this.changeDelay = BACKOFF_MIN_MS;
      return;
    }
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.changeTimer = setTimeout(() => { this.changeTimer = null; this.request('changes'); }, this.changeDelay);
    this.changeDelay = Math.min(this.changeDelay * 2, BACKOFF_MAX_MS);
  }

  private emit(account: AccountRow, result: IngestResult): void {
    if (result.changesQueued) this.request('changes');
    if (result.threadIds.length > 0) this.ctx.events.threadsChanged(account.user_id, result.threadIds);
    for (const a of result.arrivals) this.ctx.events.arrival(account.user_id, a.waitId, a.threadId);
  }

  private setState(account: AccountRow, state: AccountRow['sync_state'], error: string | null, lastSyncAt?: number): void {
    if (this.stopped) return;
    const before = this.ctx.db.prepare('SELECT sync_state, sync_error, last_sync_at FROM mail_accounts WHERE id = ?').get(account.id) as
      Pick<AccountRow, 'sync_state' | 'sync_error' | 'last_sync_at'> | undefined;
    if (!before) throw new Error(`reemail: mail account ${account.id} not found`);
    const last = lastSyncAt ?? before.last_sync_at;
    if (before.sync_state === state && before.sync_error === error && before.last_sync_at === last) return;
    this.ctx.db.prepare('UPDATE mail_accounts SET sync_state = ?, sync_error = ?, last_sync_at = ? WHERE id = ?').run(state, error, last, account.id);
    if (state === 'error' && error !== null) this.ctx.log(`${account.email}: ${error}`);
    this.ctx.events.accountChanged(account.user_id, account.id);
  }
}
