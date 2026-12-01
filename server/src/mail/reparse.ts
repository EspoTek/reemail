// Reading stored mail again with a newer parser. Messages stored by an older PARSER_VERSION (all mail from before round
// three has parsed_with 0) are fetched from the mail server again, read-only (EXAMINE, and `source: true`, which is
// BODY.PEEK[]), one batch at a time between the account's other work. They get the new body text, links, attachment
// list, problem and hasHtml; nothing else about them changes (subject, sender, date and threading stay as stored).
import type { ImapFlow } from 'imapflow';
import type { DB } from '../db.ts';
import { tx } from '../db.ts';
import { describeError } from './connect.ts';
import type { AccountRow } from './connect.ts';
import { refreshSummary } from './ingest.ts';
import { PARSER_VERSION, readMessage } from './parse.ts';
import type { ParsedMessage } from './parse.ts';
import { BATCH_BYTES, BATCH_MESSAGES, examine, searchUids } from './sync.ts';

export interface ReparseContext {
  db: DB;
  account: AccountRow;
  /** True once the account is being stopped: nothing more may be written. */
  stopped(): boolean;
  /** Called after every stored batch with the threads whose messages were read again. */
  onThreads(threadIds: string[]): void;
  log(line: string): void;
}

interface Waiting { id: string; thread_id: string; uidvalidity: number; uid: number; message_id: string }

/**
 * How many of the account's stored messages wait to be read again. A reply sent from reemail and not seen in Sent yet
 * (uid 0) has nothing to fetch and is not counted: once a sync records where it is, it is read like the rest.
 */
export function reparseLeft(db: DB, accountId: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM messages WHERE account_id = ? AND parsed_with < ? AND uid > 0')
    .get(accountId, PARSER_VERSION) as { n: number }).n;
}

/**
 * Reads one batch again: messages from one folder, newest first, at most BATCH_MESSAGES of them and BATCH_BYTES of
 * source (a larger message goes alone). Each is fetched at its UID while the folder's UIDVALIDITY is the stored one,
 * else found by its Message-ID in that folder. One found in neither place (moved or deleted in another mail client)
 * keeps its stored text and is marked as read with this parser, so it is not tried again. Returns whether more wait.
 */
export async function reparseBatch(client: ImapFlow, ctx: ReparseContext): Promise<boolean> {
  const { db, account } = ctx;
  const newest = db.prepare('SELECT folder_path FROM messages WHERE account_id = ? AND parsed_with < ? AND uid > 0 ORDER BY date DESC LIMIT 1')
    .get(account.id, PARSER_VERSION) as { folder_path: string } | undefined;
  if (newest === undefined) return false;
  const path = newest.folder_path;
  const rows = db.prepare(`SELECT id, thread_id, uidvalidity, uid, message_id FROM messages
                           WHERE account_id = ? AND parsed_with < ? AND uid > 0 AND folder_path = ? ORDER BY date DESC LIMIT ?`)
    .all(account.id, PARSER_VERSION, path, BATCH_MESSAGES) as unknown as Waiting[];

  let opened;
  try {
    opened = await examine(client, path);
  } catch (err) {
    // The server will not open the folder (deleted in another mail client, or no longer readable). Trying again on every
    // connection would stop the account's sync each time, so its messages keep the text they have.
    if ((err as { responseStatus?: unknown }).responseStatus !== 'NO') throw err;
    const kept = db.prepare('UPDATE messages SET parsed_with = ? WHERE account_id = ? AND parsed_with < ? AND uid > 0 AND folder_path = ?')
      .run(PARSER_VERSION, account.id, PARSER_VERSION, path).changes;
    const left = reparseLeft(db, account.id);
    const reason = describeError(err, 'IMAP', account.imap_host, account.imap_port);
    ctx.log(`${account.email}: reading stored mail again: can't open ${path} (${reason}), so ${kept === 1 ? 'the 1 email there keeps its' : `the ${kept} emails there keep their`} text; ${left} to go`);
    return left > 0;
  }

  const read: { row: Waiting; parsed: ParsedMessage }[] = [];
  const gone: Waiting[] = [];
  const { lock, box } = opened;
  try {
    const uidvalidity = Number(box.uidValidity);
    const sizes = await sizesOf(client, rows.filter(r => r.uidvalidity === uidvalidity).map(r => r.uid));
    // Where each message is now: at its stored UID, or wherever its Message-ID is in this folder.
    const at = new Map<string, number>();
    for (const r of rows) {
      if (r.uidvalidity === uidvalidity && sizes.has(r.uid)) {
        at.set(r.id, r.uid);
        continue;
      }
      const found = await searchUids(client, { header: { 'message-id': `<${r.message_id}>` } }, path);
      if (found.length === 0) gone.push(r);
      else at.set(r.id, Math.min(...found));
    }
    for (const [uid, size] of await sizesOf(client, [...at.values()].filter(u => !sizes.has(u)))) sizes.set(uid, size);

    const take: { row: Waiting; uid: number }[] = [];
    let bytes = 0;
    for (const r of rows) {
      const uid = at.get(r.id);
      // Removed since it was found: the next batch finds it missing.
      const size = uid === undefined ? undefined : sizes.get(uid);
      if (uid === undefined || size === undefined) continue;
      if (take.length > 0 && bytes + size > BATCH_BYTES) break;
      take.push({ row: r, uid });
      bytes += size;
    }
    const fetched = take.length === 0 ? [] : await client.fetchAll(take.map(t => t.uid), { uid: true, source: true }, { uid: true });
    const byUid = new Map(fetched.map(m => [m.uid, m]));
    for (const t of take) {
      const msg = byUid.get(t.uid);
      // Removed since its size was fetched: the next batch finds it missing.
      if (msg === undefined) continue;
      if (!msg.source) throw new Error(`reemail: the server sent no source for UID ${t.uid} in ${path}`);
      const parsed = await readMessage(msg.source, reason => ctx.log(`${account.email}: couldn't read UID ${t.uid} in ${path} (${reason}); stored as it arrived`));
      read.push({ row: t.row, parsed });
    }
  } finally {
    lock.release();
  }
  if (ctx.stopped()) return false;

  const now = Date.now();
  const threadIds = tx(db, () => {
    const update = db.prepare(`UPDATE messages SET body_text = ?, snippet = ?, attachments_json = ?, problem = ?, has_html = ?, parsed_with = ?
                               WHERE id = ?`);
    const changed = new Set<string>();
    for (const { row, parsed: p } of read) {
      update.run(p.bodyText, p.snippet, JSON.stringify(p.attachments), p.problem, p.hasHtml ? 1 : 0, PARSER_VERSION, row.id);
      changed.add(row.thread_id);
    }
    const keep = db.prepare('UPDATE messages SET parsed_with = ? WHERE id = ?');
    for (const row of gone) keep.run(PARSER_VERSION, row.id);
    for (const threadId of changed) refreshSummary(db, threadId, account, now);
    return [...changed];
  });
  if (threadIds.length > 0) ctx.onThreads(threadIds);
  const left = reparseLeft(db, account.id);
  ctx.log(`${account.email}: read ${read.length} stored email${read.length === 1 ? '' : 's'} in ${path} again` +
    `${gone.length > 0 ? `, ${gone.length} no longer there (they keep their text)` : ''}; ${left} to go`);
  return left > 0;
}

/** RFC822.SIZE by UID in the open folder. A UID with no message has no entry. */
async function sizesOf(client: ImapFlow, uids: number[]): Promise<Map<number, number>> {
  const sizes = new Map<number, number>();
  if (uids.length === 0) return sizes;
  for (const msg of await client.fetchAll(uids, { uid: true, size: true }, { uid: true })) {
    if (msg.size === undefined) throw new Error(`reemail: the server sent no size for UID ${msg.uid}`);
    sizes.set(msg.uid, msg.size);
  }
  return sizes;
}
