// Sending mail: replies, forwards and new email. Each is composed once into the exact bytes that go out over SMTP,
// stored in its thread, and queued so the same bytes can be filed in Sent if the server does not file them itself.
// Attachments come from uploads (the core's `uploads` table) and, for a forward, from the forwarded email itself.
import { randomUUID } from 'node:crypto';
import type { ConnectionOptions } from 'node:tls';
import MailComposer from 'nodemailer/lib/mail-composer';
import type { DB } from '../db.ts';
import { tx } from '../db.ts';
import { newId } from '../crypto.ts';
import type { Draft, MessageView, Person } from '../types.ts';
import { accountServers, describeError, loadAccount, smtpTransport } from './connect.ts';
import type { AccountRow } from './connect.ts';
import { insertMessage, ownAddresses, refreshSummary, sentToSelf } from './ingest.ts';
import { capText, makeSnippet, parseFull } from './parse.ts';
import type { AttachmentInfo, ParsedMessage } from './parse.ts';
import { hasForwardPrefix, replySubject } from './subject.ts';
import { attachmentViews } from '../state/views.ts';

const SMTP_TIMEOUT_MS = 20_000;
/** The most attachments one email may carry, in bytes before encoding (about 25 MB once encoded, a common server limit). */
export const ATTACHMENTS_MAX_BYTES = 18 * 1024 * 1024;

/** An error the HTTP layer can pass on: Fastify uses `statusCode` for the response status. */
export function httpError(statusCode: number, message: string, cause?: unknown): Error & { statusCode: number } {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { statusCode });
}

export interface SendContext {
  db: DB;
  secretKey: Buffer;
  tls: ConnectionOptions;
  /** How long to wait before looking for the sent email in Sent. */
  sentCopyDelayMs: number;
  /** A stored message's raw source from the mail server (the engine's fetchSource): forwards need the original. */
  fetchSource(userId: string, messageId: string): Promise<Buffer>;
}

export interface Sent { view: MessageView; threadId: string; accountId: string; copyDueAt: number }

interface OutgoingAttachment { filename: string; contentType: string; content: Buffer }

interface Outgoing {
  account: AccountRow;
  to: Person[];
  cc: Person[];
  subject: string;
  text: string;
  inReplyTo: string | null;
  references: string[];
  attachments: OutgoingAttachment[];
}

/**
 * What a reply answers and a forward passes on: the thread's latest email from someone else, or, in a thread that
 * holds only your own mail, your latest email.
 */
interface TargetRow {
  id: string;
  mine: number;
  message_id: string;
  references_json: string;
  subject: string;
  from_name: string;
  from_email: string;
  reply_to_json: string | null;
  to_json: string;
  cc_json: string;
  date: number;
}

function ownThread(db: DB, userId: string, threadId: string): { id: string; account_id: string } {
  const thread = db.prepare('SELECT id, account_id FROM threads WHERE id = ? AND user_id = ?').get(threadId, userId) as { id: string; account_id: string } | undefined;
  if (!thread) throw httpError(404, 'That conversation was not found.');
  return thread;
}

function target(db: DB, threadId: string): TargetRow {
  const row = db.prepare(`SELECT id, mine, message_id, references_json, subject, from_name, from_email, reply_to_json, to_json, cc_json, date
                          FROM messages WHERE thread_id = ? ORDER BY mine ASC, date DESC LIMIT 1`).get(threadId) as TargetRow | undefined;
  if (!row) throw new Error(`reemail: thread ${threadId} has no messages`);
  return row;
}

// ───────────── who a reply goes to ─────────────

export interface Recipients {
  account: { email: string; name: string };
  reply: { to: Person[]; cc: Person[] };
  all: { to: Person[]; cc: Person[] };
}

/**
 * Who a reply goes to. `reply`: the latest email from someone else's Reply-To, else its sender (nobody when it has
 * no sender address). `all`: everyone else on that email as Cc too, leaving out every address of the user's own.
 * In a thread holding only your own mail, a reply goes to the people your latest email went to, as in Gmail.
 */
export function recipients(db: DB, userId: string, threadId: string): Recipients {
  const thread = ownThread(db, userId, threadId);
  const account = loadAccount(db, thread.account_id);
  const t = target(db, threadId);
  const own = ownAddresses(db, userId);
  const to = t.mine === 1 ? (JSON.parse(t.to_json) as Person[]).filter(p => !own.has(p.email.toLowerCase()))
    : t.reply_to_json !== null ? (JSON.parse(t.reply_to_json) as Person[])
    : t.from_email !== '' ? [{ name: t.from_name, email: t.from_email }] : [];
  const seen = new Set([...own, ...to.map(p => p.email.toLowerCase())]);
  const cc: Person[] = [];
  for (const p of [...(JSON.parse(t.to_json) as Person[]), ...(JSON.parse(t.cc_json) as Person[])]) {
    const key = p.email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cc.push(p);
  }
  return { account: { email: account.email, name: account.name }, reply: { to, cc: [] }, all: { to, cc } };
}

// ───────────── composing and sending ─────────────

/** Builds the message: CRLF throughout, as the SMTP transport sends it, so the copy filed in Sent is byte for byte what went out. */
export async function composeMessage(o: Outgoing, now: number): Promise<{ messageId: string; raw: Buffer }> {
  const domain = o.account.email.split('@')[1];
  if (!domain) throw new Error(`reemail: account address ${o.account.email} has no domain`);
  const messageId = `${randomUUID()}@${domain}`;
  const built = await new MailComposer({
    from: { name: o.account.name, address: o.account.email },
    to: o.to.map(p => ({ name: p.name, address: p.email })),
    ...(o.cc.length > 0 ? { cc: o.cc.map(p => ({ name: p.name, address: p.email })) } : {}),
    subject: o.subject,
    text: o.text,
    date: new Date(now),
    messageId: `<${messageId}>`,
    ...(o.inReplyTo !== null ? { inReplyTo: `<${o.inReplyTo}>` } : {}),
    ...(o.references.length > 0 ? { references: o.references.map(id => `<${id}>`) } : {}),
    attachments: o.attachments.map(a => ({ filename: a.filename, contentType: a.contentType, content: a.content })),
  }).compile().build();
  // latin1 maps every byte to one character and back, so nothing but the line endings changes.
  const raw = Buffer.from(built.toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1');
  return { messageId, raw };
}

function checkDraft(draft: Draft, textRequired: boolean): void {
  if (draft.to.length === 0) throw httpError(400, 'Who is it to? Add at least one address.');
  if (textRequired && draft.text.trim() === '') throw httpError(400, 'The email is empty.');
}

interface UploadRow { id: string; name: string; content_type: string; size: number; data: Uint8Array }

/** The user's uploads with these ids, in that order. A missing one is a 404: it was sent already, or it expired. */
function uploads(db: DB, userId: string, ids: string[]): UploadRow[] {
  return ids.map(id => {
    const row = db.prepare('SELECT id, name, content_type, size, data FROM uploads WHERE id = ? AND user_id = ?').get(id, userId) as UploadRow | undefined;
    if (!row) throw httpError(404, 'An attachment is no longer here; add it again.');
    return row;
  });
}

function checkSize(attachments: OutgoingAttachment[]): void {
  const total = attachments.reduce((n, a) => n + a.content.length, 0);
  if (total > ATTACHMENTS_MAX_BYTES) {
    throw httpError(413, `The attachments come to ${(total / 1024 / 1024).toFixed(1)} MB, more than the ${ATTACHMENTS_MAX_BYTES / 1024 / 1024} MB one email can carry.`);
  }
}

/**
 * Sends over SMTP, then stores the message in its thread (a new one when threadId is null), queues the copy for
 * Sent and deletes the uploads it carried, in one transaction. Nothing is stored when sending fails.
 */
async function sendAndStore(ctx: SendContext, o: Outgoing, threadId: string | null, uploadIds: string[], what: string): Promise<Sent> {
  const now = Date.now();
  const { messageId, raw } = await composeMessage(o, now);
  const smtp = accountServers(o.account, ctx.secretKey).smtp;
  const transport = smtpTransport(smtp, ctx.tls, SMTP_TIMEOUT_MS);
  const envelopeTo = [...new Set([...o.to, ...o.cc].map(p => p.email.toLowerCase()))];
  try {
    await transport.sendMail({ envelope: { from: o.account.email, to: envelopeTo }, raw });
  } catch (err) {
    throw httpError(502, `Your ${what} was not sent. ${describeError(err, 'SMTP', smtp.host, smtp.port)}`, err);
  } finally {
    transport.close();
  }

  const body = capText(o.text.replace(/\r\n?/g, '\n'));
  const attachments: AttachmentInfo[] = o.attachments.map(a => ({ filename: a.filename, contentType: a.contentType, size: a.content.length }));
  const parsed: ParsedMessage = {
    messageId,
    inReplyTo: o.inReplyTo,
    references: o.references,
    subject: o.subject,
    from: { name: o.account.name, email: o.account.email },
    replyTo: null,
    to: o.to,
    cc: o.cc,
    date: now,
    bodyText: body,
    snippet: makeSnippet(body),
    attachments,
    problem: null,
    hasHtml: false,
  };
  const id = newId();
  const copyDueAt = now + ctx.sentCopyDelayMs;
  const thread = tx(ctx.db, () => {
    let t = threadId;
    if (t === null) {
      // As on arrival from Sent: a new email to yourself is mail to sort, one only to others is filed as Done.
      t = newId();
      const status = sentToSelf(parsed, ownAddresses(ctx.db, o.account.user_id)) ? 'inbox' : 'done';
      ctx.db.prepare(`INSERT INTO threads (id, user_id, account_id, subject, from_name, from_email, date, snippet,
                        status, bucket_id, due, kicked_at, unread, created_at, updated_at)
                      VALUES (?, ?, ?, '', '', '', 0, '', ?, NULL, NULL, NULL, 0, ?, ?)`)
        .run(t, o.account.user_id, o.account.id, status, now, now);
    }
    // folder '' and uid 0 until the Sent sync sees it; then ingest records where it lives.
    insertMessage(ctx.db, { id, accountId: o.account.id, threadId: t, folderPath: '', uidvalidity: 0, uid: 0, parsed, date: now, mine: true, now });
    refreshSummary(ctx.db, t, o.account, now);
    ctx.db.prepare('INSERT INTO sent_copies (account_id, message_id, raw, due_at) VALUES (?, ?, ?, ?)').run(o.account.id, messageId, raw, copyDueAt);
    for (const uploadId of uploadIds) ctx.db.prepare('DELETE FROM uploads WHERE id = ?').run(uploadId);
    return t;
  });

  return {
    threadId: thread,
    accountId: o.account.id,
    copyDueAt,
    view: { id, from: parsed.from, to: o.to, cc: o.cc, date: now, mine: true, body, snippet: parsed.snippet, attachments: attachmentViews(attachments), problem: null, hasHtml: false },
  };
}

function uploaded(rows: UploadRow[]): OutgoingAttachment[] {
  return rows.map(u => ({ filename: u.name, contentType: u.content_type, content: Buffer.from(u.data) }));
}

/** A reply in a thread, answering its latest email from someone else (or your own, when there is none), to the people the draft names. */
export async function sendReply(ctx: SendContext, userId: string, threadId: string, draft: Draft): Promise<Sent> {
  const thread = ownThread(ctx.db, userId, threadId);
  checkDraft(draft, true);
  const t = target(ctx.db, threadId);
  const attachments = uploaded(uploads(ctx.db, userId, draft.attachments));
  checkSize(attachments);
  const outgoing: Outgoing = {
    account: loadAccount(ctx.db, thread.account_id), to: draft.to, cc: draft.cc, subject: replySubject(t.subject), text: draft.text,
    inReplyTo: t.message_id, references: [...(JSON.parse(t.references_json) as string[]), t.message_id], attachments,
  };
  return sendAndStore(ctx, outgoing, threadId, draft.attachments, 'reply');
}

/**
 * Forwards a thread's latest email from someone else (or your own, when there is none): the draft's text, then the email itself as it was written
 * (fetched from the mail server, nothing cut), with its attachments and the draft's. Stored in the same thread; it
 * names the original in References (not In-Reply-To, as it is not a reply), so answers to it join this thread too.
 */
export async function forward(ctx: SendContext, userId: string, threadId: string, draft: Draft): Promise<Sent> {
  const thread = ownThread(ctx.db, userId, threadId);
  checkDraft(draft, false);
  const t = target(ctx.db, threadId);
  const added = uploaded(uploads(ctx.db, userId, draft.attachments));
  const original = await parseFull(await ctx.fetchSource(userId, t.id));
  const attachments = [
    ...original.attachments.filter(a => !a.related).map(a => ({ filename: a.filename, contentType: a.contentType, content: a.content })),
    ...added,
  ];
  checkSize(attachments);
  const who = (p: Person) => (p.name && p.name !== p.email.split('@')[0] ? `${p.name} <${p.email}>` : p.email);
  const to = JSON.parse(t.to_json) as Person[];
  const cc = JSON.parse(t.cc_json) as Person[];
  const header = [
    '---------- Forwarded message ---------',
    `From: ${t.from_email === '' ? (t.from_name || 'unknown') : who({ name: t.from_name, email: t.from_email })}`,
    `Date: ${new Date(t.date).toUTCString()}`,
    `Subject: ${t.subject}`,
    ...(to.length > 0 ? [`To: ${to.map(who).join(', ')}`] : []),
    ...(cc.length > 0 ? [`Cc: ${cc.map(who).join(', ')}`] : []),
  ].join('\n');
  const text = `${draft.text.trimEnd()}${draft.text.trim() === '' ? '' : '\n\n'}${header}\n\n${plainLinks(original.text)}`;
  const outgoing: Outgoing = {
    account: loadAccount(ctx.db, thread.account_id), to: draft.to, cc: draft.cc,
    subject: hasForwardPrefix(t.subject) ? t.subject : 'Fwd: ' + t.subject, text,
    inReplyTo: null, references: [...(JSON.parse(t.references_json) as string[]), t.message_id], attachments,
  };
  return sendAndStore(ctx, outgoing, threadId, draft.attachments, 'forward');
}

/** Link markers (U+E000 text U+E001 url U+E002) as plain text: "text <url>", or the url alone when they are the same. */
export function plainLinks(text: string): string {
  return text.replace(/([^-]*)([^-]*)/g, (_m, label: string, url: string) =>
    label === url || label.trim() === '' ? url : `${label} <${url}>`);
}

/** A new email from one of the user's accounts, starting a thread of its own. */
export async function compose(ctx: SendContext, userId: string, accountId: string, subject: string, draft: Draft): Promise<Sent> {
  const owned = ctx.db.prepare('SELECT id FROM mail_accounts WHERE id = ? AND user_id = ?').get(accountId, userId);
  if (owned === undefined) throw httpError(404, 'That mail account was not found.');
  checkDraft(draft, true);
  const attachments = uploaded(uploads(ctx.db, userId, draft.attachments));
  checkSize(attachments);
  const outgoing: Outgoing = {
    account: loadAccount(ctx.db, accountId), to: draft.to, cc: draft.cc, subject: subject.trim(), text: draft.text,
    inReplyTo: null, references: [], attachments,
  };
  return sendAndStore(ctx, outgoing, null, draft.attachments, 'email');
}
