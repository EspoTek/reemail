// Fetching a message's raw source from the mail server, read-only, over the account's own connection: for opening
// attachments, showing an email as sent (its HTML), and forwarding. The message is a stored one (its id in messages) or
// one found on the server by searching older mail (its ref, which says where it is on the server).
import type { ImapFlow } from 'imapflow';
import { z } from 'zod';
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

/**
 * Where an email found on the mail server lives, as its ref carries it. where: found in Sent ('sent'), or in the
 * Archive or All Mail folder ('archive'). date: its Date header, else the server's received date (ms).
 */
export interface FoundLocation extends StoredLocation { accountId: string; where: 'sent' | 'archive'; date: number }

/** A ref starts with this; a stored message's id (12 base64url characters, crypto.ts newId) never has a dot. */
const REF_PREFIX = 'found.';
const RefFields = z.tuple([
  z.string().min(1), z.string().min(1), z.number().int().positive(), z.number().int().positive(), z.string().min(1),
  z.enum(['sent', 'archive']), z.number().int(),
]);

/** The ref of an email found on the mail server: where it is, so it can be opened without being stored. */
export function foundRef(at: FoundLocation): string {
  const fields: z.infer<typeof RefFields> = [at.accountId, at.folderPath, at.uidvalidity, at.uid, at.messageId, at.where, at.date];
  return REF_PREFIX + Buffer.from(JSON.stringify(fields)).toString('base64url');
}

/**
 * Where the email a ref names lives on the mail server; null when the id is not a ref, but a stored message's id (a
 * documented outcome the callers branch on). A ref that does not read as one is a 404, as an unknown id is.
 */
export function foundLocationOrNull(id: string): FoundLocation | null {
  if (!id.startsWith(REF_PREFIX)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(id.slice(REF_PREFIX.length), 'base64url').toString('utf8'));
  } catch (err) {
    if (err instanceof SyntaxError) throw httpError(404, 'That email was not found.');
    throw err;
  }
  const fields = RefFields.safeParse(raw);
  if (!fields.success) throw httpError(404, 'That email was not found.');
  const [accountId, folderPath, uidvalidity, uid, messageId, where, date] = fields.data;
  return { accountId, folderPath, uidvalidity, uid, messageId, where, date };
}

interface Located { accountId: string; email: string; at: StoredLocation }

/** The account and server location of a stored message (by id) or a found one (by ref), when it is this user's. */
function locate(db: DB, userId: string, id: string): Located {
  const found = foundLocationOrNull(id);
  if (found !== null) {
    const account = db.prepare('SELECT email FROM mail_accounts WHERE id = ? AND user_id = ?').get(found.accountId, userId) as { email: string } | undefined;
    if (account === undefined) throw httpError(404, 'That email was not found.');
    return { accountId: found.accountId, email: account.email, at: found };
  }
  const row = db.prepare(`SELECT m.account_id, a.email, m.folder_path, m.uidvalidity, m.uid, m.message_id
                          FROM messages m JOIN mail_accounts a ON a.id = m.account_id
                          WHERE m.id = ? AND a.user_id = ?`).get(id, userId) as Row | undefined;
  if (row === undefined) throw httpError(404, 'That email was not found.');
  // A reply sent from reemail that has not been seen in Sent yet: the next sync records where it is.
  if (row.uid === 0) throw httpError(409, "This email isn't on the mail server yet.");
  return { accountId: row.account_id, email: row.email, at: { folderPath: row.folder_path, uidvalidity: row.uidvalidity, uid: row.uid, messageId: row.message_id } };
}

interface Row { account_id: string; email: string; folder_path: string; uidvalidity: number; uid: number; message_id: string }

/**
 * The raw source of a stored message (its id) or of one found on the server (its ref). HTTP errors: 404 when it is not
 * this user's or no longer on the server, 409 when it is not on the server yet, 503 when its account is not connected.
 */
export async function fetchSource(ctx: SourceContext, userId: string, id: string): Promise<Buffer> {
  const { accountId, email, at } = locate(ctx.db, userId, id);
  const runner = ctx.runners.get(accountId);
  const source = runner === undefined ? 'offline' : await runner.fetchSource(at);
  if (source === 'offline') throw httpError(503, `${email} isn't connected right now, so this email can't be fetched from the mail server.`);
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
