// Older mail on the mail server: searching an account's Sent, Archive and All Mail folders over IMAP, read-only, for
// mail reemail does not hold (it reads INBOX, Junk, the folders switched on, and Sent from 90 days before the account
// was added); opening one such email without storing it; and storing it when you reply to it or forward it.
import type { ImapFlow, MessageAddressObject } from 'imapflow';
import type { DB } from '../db.ts';
import { tx } from '../db.ts';
import { newId } from '../crypto.ts';
import type { FoundMessage, FoundSearch, FoundView, Person } from '../types.ts';
import { checkAccount, searchWords } from '../state/search.ts';
import { attachmentViews } from '../state/views.ts';
import type { AccountRow } from './connect.ts';
import { loadAccount } from './connect.ts';
import { archiveFolderOrNull } from './changes.ts';
import { findThread, insertMessage, refreshSummary } from './ingest.ts';
import { parseMessage, readMessage, toPerson, unbracket } from './parse.ts';
import { httpError } from './send.ts';
import type { FoundLocation, SourceContext } from './source.ts';
import { fetchSource, foundLocationOrNull, foundRef } from './source.ts';
import { examine, searchUids } from './sync.ts';

/** The most results a search shows, as for mail in reemail (state/search.ts). */
const MAX_RESULTS = 50;
/** The newest matches looked at in each folder: enough for MAX_RESULTS once the mail reemail holds is left out. */
const PER_FOLDER = 100;

export interface FoundContext extends SourceContext {
  log(line: string): void;
}

/** One email a folder search found, as its envelope says. */
export interface FoundHit {
  at: FoundLocation;
  subject: string;
  from: Person;
  to: Person[];
}

/**
 * The folders older mail is searched in: Sent, the Archive folder (archiveFolderOrNull, where Done files mail), and the
 * folder the server flags \All (Gmail's All Mail, which holds archived mail there).
 */
function searchedFolders(folders: Awaited<ReturnType<ImapFlow['list']>>, account: AccountRow): Map<string, FoundLocation['where']> {
  if (account.sent_path === null) throw new Error(`reemail: account ${account.id} is connected but has no Sent folder recorded`);
  const out = new Map<string, FoundLocation['where']>();
  for (const f of folders) {
    if (f.specialUse === '\\All' && !f.flags.has('\\Noselect') && !f.flags.has('\\NonExistent')) out.set(f.path, 'archive');
  }
  const archive = archiveFolderOrNull(folders);
  if (archive !== null) out.set(archive, 'archive');
  out.set(account.sent_path, 'sent');
  return out;
}

/**
 * Every email in the account's searched folders where each word is in the subject, sender, To, Cc or text (IMAP SEARCH,
 * which ignores case), at most PER_FOLDER from each folder, the newest. One search per word, since one IMAP OR can't
 * hold another beside it, and the UIDs found for every word are kept.
 */
export async function searchFolders(client: ImapFlow, account: AccountRow, words: string[]): Promise<FoundHit[]> {
  const hits: FoundHit[] = [];
  for (const [path, where] of searchedFolders(await client.list(), account)) {
    const { lock, box } = await examine(client, path);
    try {
      let uids: number[] | null = null;
      for (const w of words) {
        const found = new Set(await searchUids(client, { or: [{ subject: w }, { from: w }, { to: w }, { cc: w }, { body: w }] }, path));
        uids = uids === null ? [...found] : uids.filter(u => found.has(u));
        if (uids.length === 0) break;
      }
      const newest = uids!.sort((a, b) => b - a).slice(0, PER_FOLDER);
      if (newest.length === 0) continue;
      const uidvalidity = Number(box.uidValidity);
      for (const msg of await client.fetchAll(newest, { uid: true, envelope: true, internalDate: true }, { uid: true })) {
        const env = msg.envelope;
        if (env === undefined) throw new Error(`reemail: the server sent no envelope for UID ${msg.uid} in ${path}`);
        if (msg.internalDate === undefined) throw new Error(`reemail: the server sent no INTERNALDATE for UID ${msg.uid} in ${path}`);
        const header = env.date === undefined ? NaN : new Date(env.date).getTime();
        const date = Number.isNaN(header) ? new Date(msg.internalDate).getTime() : header;
        // Mail without a Message-ID is stored under one made from its content, so read it to know whether it is stored.
        const messageId = env.messageId ? unbracket(env.messageId) : (await parseMessage(await sourceOf(client, msg.uid, path))).messageId;
        hits.push({
          at: { accountId: account.id, folderPath: path, uidvalidity, uid: msg.uid, messageId, where, date },
          subject: (env.subject ?? '').trim(),
          from: people(env.from)[0] ?? { name: '', email: '' },
          to: people(env.to),
        });
      }
    } finally {
      lock.release();
    }
  }
  return hits;
}

function people(list: MessageAddressObject[] | undefined): Person[] {
  return (list ?? []).flatMap(a => (a.address ? [toPerson(a.name, a.address)] : []));
}

async function sourceOf(client: ImapFlow, uid: number, path: string): Promise<Buffer> {
  const msg = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
  if (msg === false || !msg.source) throw new Error(`reemail: the server sent no source for UID ${uid} in ${path}`);
  return msg.source;
}

/**
 * Searches older mail on the servers of every account of this user's (or one), each over its own connection at once.
 * Mail reemail holds is left out, and so is a second copy of the same email (the one in Sent is kept). Newest first.
 */
export async function searchServer(ctx: FoundContext, userId: string, q: string, accountId: string | undefined): Promise<FoundSearch> {
  const words = searchWords(q);
  if (accountId !== undefined) checkAccount(ctx.db, userId, accountId);
  const accounts = (ctx.db.prepare('SELECT id FROM mail_accounts WHERE user_id = ? ORDER BY created_at').all(userId) as { id: string }[])
    .filter(a => accountId === undefined || a.id === accountId)
    .map(a => loadAccount(ctx.db, a.id));
  const searched = await Promise.all(accounts.map(async a => {
    const runner = ctx.runners.get(a.id);
    return { account: a, hits: runner === undefined ? 'offline' as const : await runner.searchFolders(words) };
  }));
  const found: FoundView[] = [];
  const notConnected: string[] = [];
  for (const { account, hits } of searched) {
    if (hits === 'offline') notConnected.push(account.email);
    else found.push(...views(ctx.db, account, hits));
  }
  found.sort((a, b) => b.date - a.date);
  return { found: found.slice(0, MAX_RESULTS), notConnected };
}

/** One account's hits as the API shows them: one per email, without the mail reemail holds. */
function views(db: DB, account: AccountRow, hits: FoundHit[]): FoundView[] {
  const stored = new Set((db.prepare('SELECT message_id FROM messages WHERE account_id = ? AND message_id IN (SELECT value FROM json_each(?))')
    .all(account.id, JSON.stringify(hits.map(h => h.at.messageId))) as { message_id: string }[]).map(r => r.message_id));
  const byId = new Map<string, FoundHit>();
  for (const h of hits) {
    if (stored.has(h.at.messageId)) continue;
    const seen = byId.get(h.at.messageId);
    if (seen === undefined || (seen.at.where !== 'sent' && h.at.where === 'sent')) byId.set(h.at.messageId, h);
  }
  return [...byId.values()].map(h => ({
    ref: foundRef(h.at),
    accountId: account.id,
    subject: h.subject,
    from: h.at.where === 'sent' ? h.to[0] ?? { name: account.name, email: account.email } : h.from,
    date: h.at.date,
    where: h.at.where,
  }));
}

function locationOf(ref: string): FoundLocation {
  const at = foundLocationOrNull(ref);
  if (at === null) throw httpError(404, 'That email was not found.');
  return at;
}

/** Reads a found email from its mail server (fetchSource checks that it is this user's). */
async function readFound(ctx: FoundContext, userId: string, ref: string) {
  const at = locationOf(ref);
  const source = await fetchSource(ctx, userId, ref);
  const parsed = await readMessage(source, reason => ctx.log(`couldn't read UID ${at.uid} in ${at.folderPath} (${reason}); shown as it arrived`));
  return { at, parsed };
}

export async function openFound(ctx: FoundContext, userId: string, ref: string): Promise<FoundMessage> {
  const { at, parsed: p } = await readFound(ctx, userId, ref);
  return {
    ref,
    accountId: at.accountId,
    subject: p.subject,
    where: at.where,
    message: {
      id: ref,
      from: p.from,
      to: p.to,
      cc: p.cc,
      date: p.date ?? at.date,
      mine: at.where === 'sent',
      body: p.bodyText,
      snippet: p.snippet,
      attachments: attachmentViews(p.attachments),
      problem: p.problem,
      hasHtml: p.hasHtml,
    },
  };
}

/**
 * Stores a found email so it can be replied to or forwarded: in the conversation it belongs to (findThread), which
 * keeps its place, or else as a thread of its own filed as Done. Yours when it was found in Sent. When it is stored
 * already (a sync got there first), its thread. Nothing changes on the mail server.
 */
export async function keepFound(ctx: FoundContext, userId: string, ref: string, now: number): Promise<string> {
  const { at, parsed: p } = await readFound(ctx, userId, ref);
  const account = loadAccount(ctx.db, at.accountId);
  return tx(ctx.db, () => {
    const known = ctx.db.prepare('SELECT thread_id FROM messages WHERE account_id = ? AND message_id = ?').get(account.id, p.messageId) as { thread_id: string } | undefined;
    if (known !== undefined) return known.thread_id;
    const date = p.date ?? at.date;
    let threadId = findThread(ctx.db, account, p, date);
    if (threadId === null) {
      threadId = newId();
      ctx.db.prepare(`INSERT INTO threads (id, user_id, account_id, subject, from_name, from_email, date, snippet,
                        status, bucket_id, due, kicked_at, unread, created_at, updated_at)
                      VALUES (?, ?, ?, '', '', '', 0, '', 'done', NULL, NULL, NULL, 0, ?, ?)`)
        .run(threadId, account.user_id, account.id, now, now);
    }
    insertMessage(ctx.db, {
      id: newId(), accountId: account.id, threadId, folderPath: at.folderPath, uidvalidity: at.uidvalidity, uid: at.uid,
      parsed: p, date, mine: at.where === 'sent', now,
    });
    refreshSummary(ctx.db, threadId, account, now);
    return threadId;
  });
}
