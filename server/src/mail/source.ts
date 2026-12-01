// Fetching a stored message's raw source from the mail server, read-only, over the account's own connection: for
// opening attachments, showing an email as sent (its HTML), and forwarding.
import type { ImapFlow } from 'imapflow';
import type { DB } from '../db.ts';
import type { AccountRunner } from './account.ts';
import { httpError } from './send.ts';
import { examine, searchUids } from './sync.ts';

export interface SourceContext {
  db: DB;
  runners: Map<string, AccountRunner>;
}

/** Where a stored message was last seen on the mail server. */
export interface StoredLocation { folderPath: string; uidvalidity: number; uid: number; messageId: string }

interface Row { account_id: string; email: string; folder_path: string; uidvalidity: number; uid: number; message_id: string }

/** The message's raw source. HTTP errors: 404 when it is not this user's or no longer on the server, 409 when it is not on the server yet, 503 when its account is not connected. */
export async function fetchSource(ctx: SourceContext, userId: string, messageId: string): Promise<Buffer> {
  const row = ctx.db.prepare(`SELECT m.account_id, a.email, m.folder_path, m.uidvalidity, m.uid, m.message_id
                              FROM messages m JOIN mail_accounts a ON a.id = m.account_id
                              WHERE m.id = ? AND a.user_id = ?`).get(messageId, userId) as Row | undefined;
  if (row === undefined) throw httpError(404, 'That email was not found.');
  // A reply sent from reemail that has not been seen in Sent yet: the next sync records where it is.
  if (row.uid === 0) throw httpError(409, "This email isn't on the mail server yet.");
  const runner = ctx.runners.get(row.account_id);
  const source = runner === undefined
    ? 'offline'
    : await runner.fetchSource({ folderPath: row.folder_path, uidvalidity: row.uidvalidity, uid: row.uid, messageId: row.message_id });
  if (source === 'offline') throw httpError(503, `${row.email} isn't connected right now, so this email can't be fetched from the mail server.`);
  if (source === 'gone') throw httpError(404, 'This email is no longer on the mail server.');
  return source;
}

/**
 * Reads a message's source on an account's connection: EXAMINE its folder, fetch it by UID while the folder's
 * UIDVALIDITY is the stored one, and when it is not at that UID, look it up by Message-ID in the same folder. 'gone'
 * when it is in neither (moved or deleted in another mail client, or its folder deleted).
 */
export async function readSource(client: ImapFlow, at: StoredLocation): Promise<Buffer | 'gone'> {
  let opened;
  try {
    opened = await examine(client, at.folderPath);
  } catch (err) {
    // ImapFlow marks a refused open of a mailbox that does not exist (it checks with LIST).
    if ((err as { mailboxMissing?: unknown }).mailboxMissing === true) return 'gone';
    throw err;
  }
  const { lock, box } = opened;
  try {
    if (Number(box.uidValidity) === at.uidvalidity) {
      const source = await sourceAtOrNull(client, at.uid, at.folderPath);
      if (source !== null) return source;
    }
    const found = await searchUids(client, { header: { 'message-id': `<${at.messageId}>` } }, at.folderPath);
    if (found.length === 0) return 'gone';
    return (await sourceAtOrNull(client, Math.min(...found), at.folderPath)) ?? 'gone';
  } finally {
    lock.release();
  }
}

/** The source at a UID in the open folder; null when there is no message at that UID (a documented outcome). */
async function sourceAtOrNull(client: ImapFlow, uid: number, path: string): Promise<Buffer | null> {
  const msg = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
  if (msg === false) return null;
  if (!msg.source) throw new Error(`reemail: the server sent no source for UID ${uid} in ${path}`);
  return msg.source;
}
