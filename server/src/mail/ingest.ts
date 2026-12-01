// Writes fetched mail into the database: messages, threading, thread summaries, and the few triage
// columns the mail engine owns on arrival (new threads, unread, done -> inbox) plus "waiting on" arrivals.
// Every function here is synchronous and runs inside the caller's transaction.
import type { DB } from '../db.ts';
import { newId } from '../crypto.ts';
import type { Person } from '../types.ts';
import type { AccountRow } from './connect.ts';
import { PARSER_VERSION } from './parse.ts';
import type { AttachmentInfo, ParsedMessage } from './parse.ts';
import { hasReplyPrefix, normaliseSubject } from './subject.ts';
import { queueOutOfBin } from '../state/mailchanges.ts';

const DAY = 24 * 60 * 60 * 1000;
const SUBJECT_WINDOW = 30 * DAY;
/** IMAP calls the inbox INBOX on every server (RFC 3501), and the engine syncs it by that name. */
const INBOX = 'INBOX';

/** One message fetched from a folder. */
export interface FetchedMessage {
  parsed: ParsedMessage;
  folderPath: string;
  /** Found in the account's Sent folder: yours, whichever of your addresses it was sent from. */
  inSent: boolean;
  uidvalidity: number;
  uid: number;
  /** The server's \Seen flag. */
  seen: boolean;
  /** The server's received date (INTERNALDATE), ms. Used when the Date header is missing or unreadable. */
  receivedAt: number;
}

/**
 * 'initial': the first pass over a folder (or a pass after its UIDVALIDITY changed). Unread comes from
 * \Seen and waits are not matched, since this is old mail. 'live': mail that arrived since the last pass.
 */
export type IngestMode = 'initial' | 'live';

export interface IngestResult {
  /** Threads created or changed, each once. */
  threadIds: string[];
  arrivals: { waitId: string; threadId: string }[];
  /** Messages stored (not counting ones already known). */
  stored: number;
  /** Changes for the mail server were queued (a reply brought a binned thread back): the account should make them. */
  changesQueued: boolean;
}

interface ExistingRow { id: string; folder_path: string; uidvalidity: number; uid: number }
interface ThreadRow { id: string; status: string; unread: number }

export function ingestMessages(db: DB, account: AccountRow, messages: FetchedMessage[], mode: IngestMode, now: number): IngestResult {
  const changed = new Set<string>();
  const arrivals: IngestResult['arrivals'] = [];
  let changesQueued = false;
  let stored = 0;
  const own = account.email.toLowerCase();

  for (const m of messages) {
    const p = m.parsed;
    const existing = db.prepare('SELECT id, folder_path, uidvalidity, uid FROM messages WHERE account_id = ? AND message_id = ? LIMIT 1')
      .get(account.id, p.messageId) as ExistingRow | undefined;
    if (existing) {
      // Known already. Record where it lives now when it is a reply sent from reemail now seen in a folder, a
      // folder read again after its UIDVALIDITY changed, or mail back in INBOX from elsewhere (undo moved it back
      // from the archive, perhaps before reemail recorded that move). Otherwise it is the same mail in a second
      // folder. Either way it is not new mail: nothing else changes (no unread, no status, no wait arrival).
      const backInInbox = m.folderPath === INBOX && existing.folder_path !== INBOX;
      if (existing.uid === 0 || backInInbox || (existing.folder_path === m.folderPath && existing.uidvalidity !== m.uidvalidity)) {
        db.prepare('UPDATE messages SET folder_path = ?, uidvalidity = ?, uid = ? WHERE id = ?').run(m.folderPath, m.uidvalidity, m.uid, existing.id);
      }
      continue;
    }

    const mine = m.inSent || p.from.email.toLowerCase() === own;
    const date = p.date ?? m.receivedAt;
    let threadId = findThread(db, account, p, date);
    if (threadId === null) {
      threadId = newId();
      db.prepare(`INSERT INTO threads (id, user_id, account_id, subject, from_name, from_email, date, snippet, has_incoming,
                    status, bucket_id, due, kicked_at, unread, created_at, updated_at)
                  VALUES (?, ?, ?, '', '', '', 0, '', 0, 'inbox', NULL, NULL, NULL, ?, ?, ?)`)
        .run(threadId, account.user_id, account.id, mine ? 0 : unreadFor(mode, m.seen), now, now);
    } else if (!mine) {
      const t = db.prepare('SELECT id, status, unread FROM threads WHERE id = ?').get(threadId) as ThreadRow | undefined;
      if (!t) throw new Error(`reemail: thread ${threadId} vanished while storing a message`);
      // A reply to something finished (Done) or binned is new again (the owner's call for the Bin, 2026-12-01: otherwise
      // the reply would show on their phone but not in reemail). A thread in a bucket keeps its bucket, due date and kick.
      const status = t.status === 'done' || t.status === 'trash' ? 'inbox' : t.status;
      // Its older mail stays in the archive, as in any mail client: undo of that Done no longer brings it back.
      if (t.status === 'done') db.prepare('UPDATE messages SET moved_from = NULL WHERE thread_id = ?').run(threadId);
      const unread = unreadFor(mode, m.seen) === 1 ? 1 : t.unread;
      db.prepare('UPDATE threads SET status = ?, unread = ? WHERE id = ?').run(status, unread, threadId);
      // Its older mail goes back out of Trash, so the server emptying its Trash never deletes it.
      if (t.status === 'trash' && queueOutOfBin(db, threadId, now)) changesQueued = true;
    }

    insertMessage(db, {
      id: newId(), accountId: account.id, threadId, folderPath: m.folderPath, uidvalidity: m.uidvalidity, uid: m.uid,
      parsed: p, date, mine, now,
    });
    refreshSummary(db, threadId, account, now);
    changed.add(threadId);
    stored++;

    if (mode === 'live' && !mine) arrivals.push(...matchWaits(db, account, p.from, threadId, now));
  }
  return { threadIds: [...changed], arrivals, stored, changesQueued };
}

function unreadFor(mode: IngestMode, seen: boolean): number {
  return mode === 'live' || !seen ? 1 : 0;
}

export interface NewMessage {
  id: string;
  accountId: string;
  threadId: string;
  folderPath: string;
  uidvalidity: number;
  uid: number;
  parsed: ParsedMessage;
  date: number;
  mine: boolean;
  now: number;
}

export function insertMessage(db: DB, m: NewMessage): void {
  const p = m.parsed;
  db.prepare(`INSERT INTO messages (id, account_id, thread_id, folder_path, uidvalidity, uid, message_id, in_reply_to, references_json,
                subject, from_name, from_email, to_json, cc_json, reply_to_json, date, body_text, snippet, attachments_json, mine, created_at,
                problem, has_html, parsed_with)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(m.id, m.accountId, m.threadId, m.folderPath, m.uidvalidity, m.uid, p.messageId, p.inReplyTo, JSON.stringify(p.references),
      p.subject, p.from.name, p.from.email, JSON.stringify(p.to), JSON.stringify(p.cc), p.replyTo === null ? null : JSON.stringify(p.replyTo),
      m.date, p.bodyText, p.snippet, JSON.stringify(p.attachments satisfies AttachmentInfo[]), m.mine ? 1 : 0, m.now,
      p.problem, p.hasHtml ? 1 : 0, PARSER_VERSION);
}

// ───────────── threading ─────────────

/**
 * The thread a message belongs to, or null for a new thread (a documented outcome the caller branches on).
 * 1. In-Reply-To or References names a stored message.  2. A stored message replies to this one (it was
 * stored first).  3. A reply-prefixed subject matches a recent thread that shares a participant.
 */
export function findThread(db: DB, account: AccountRow, p: ParsedMessage, date: number): string | null {
  const ids = [...new Set([p.inReplyTo, ...p.references].filter((id): id is string => id !== null && id !== ''))];
  if (ids.length > 0) {
    const row = db.prepare(`SELECT thread_id FROM messages WHERE account_id = ? AND message_id IN (${ids.map(() => '?').join(',')})
                            ORDER BY date DESC LIMIT 1`).get(account.id, ...ids) as { thread_id: string } | undefined;
    if (row) return row.thread_id;
  }

  const child = db.prepare('SELECT thread_id FROM messages WHERE account_id = ? AND in_reply_to = ? ORDER BY date LIMIT 1')
    .get(account.id, p.messageId) as { thread_id: string } | undefined;
  if (child) return child.thread_id;

  if (!hasReplyPrefix(p.subject)) return null;
  const subject = normaliseSubject(p.subject);
  if (subject === '') return null;
  const own = account.email.toLowerCase();
  const people = new Set([p.from, ...p.to, ...p.cc].map(x => x.email.toLowerCase()).filter(e => e !== own));
  if (people.size === 0) return null;
  const candidates = db.prepare('SELECT id, subject FROM threads WHERE account_id = ? AND date BETWEEN ? AND ? ORDER BY date DESC')
    .all(account.id, date - SUBJECT_WINDOW, date + SUBJECT_WINDOW) as { id: string; subject: string }[];
  for (const t of candidates) {
    if (normaliseSubject(t.subject) !== subject) continue;
    if (threadPeople(db, t.id).some(e => e !== own && people.has(e))) return t.id;
  }
  return null;
}

function threadPeople(db: DB, threadId: string): string[] {
  const rows = db.prepare('SELECT from_email, to_json, cc_json FROM messages WHERE thread_id = ?').all(threadId) as { from_email: string; to_json: string; cc_json: string }[];
  return rows.flatMap(r => [r.from_email, ...(JSON.parse(r.to_json) as Person[]).map(x => x.email), ...(JSON.parse(r.cc_json) as Person[]).map(x => x.email)])
    .map(e => e.toLowerCase());
}

// ───────────── thread summary ─────────────

interface SummaryRow { subject: string; from_name: string; from_email: string; snippet: string; to_json: string }

/**
 * date = the latest message either way; subject, sender and snippet from the latest message that is not
 * yours. A thread that so far holds only your own mail (hidden from the UI by has_incoming = 0) shows
 * your latest message, with the person you wrote to as its "from".
 */
export function refreshSummary(db: DB, threadId: string, account: AccountRow, now: number): void {
  const latest = db.prepare('SELECT MAX(date) AS date FROM messages WHERE thread_id = ?').get(threadId) as { date: number | null };
  if (latest.date === null) throw new Error(`reemail: thread ${threadId} has no messages`);
  const incoming = db.prepare('SELECT subject, from_name, from_email, snippet, to_json FROM messages WHERE thread_id = ? AND mine = 0 ORDER BY date DESC LIMIT 1')
    .get(threadId) as SummaryRow | undefined;
  let s: { subject: string; name: string; email: string; snippet: string };
  if (incoming) {
    s = { subject: incoming.subject, name: incoming.from_name, email: incoming.from_email, snippet: incoming.snippet };
  } else {
    const own = db.prepare('SELECT subject, from_name, from_email, snippet, to_json FROM messages WHERE thread_id = ? ORDER BY date DESC LIMIT 1')
      .get(threadId) as SummaryRow | undefined;
    if (!own) throw new Error(`reemail: thread ${threadId} has no messages`);
    const to = (JSON.parse(own.to_json) as Person[])[0] ?? { name: account.name, email: account.email };
    s = { subject: own.subject, name: to.name, email: to.email, snippet: own.snippet };
  }
  db.prepare(`UPDATE threads SET subject = ?, from_name = ?, from_email = ?, snippet = ?, date = ?, has_incoming = ?, updated_at = ? WHERE id = ?`)
    .run(s.subject, s.name, s.email, s.snippet, latest.date, incoming ? 1 : 0, now, threadId);
}

// ───────────── waiting on ─────────────

interface WaitRow { id: string; who: string; email: string | null }

/** Open waits for this account that the sender answers: by address when the wait has one, else by name or address containing `who`. */
export function matchWaits(db: DB, account: AccountRow, from: Person, threadId: string, now: number): { waitId: string; threadId: string }[] {
  const waits = db.prepare('SELECT id, who, email FROM waits WHERE user_id = ? AND account_id = ? AND thread_id IS NULL ORDER BY created_at')
    .all(account.user_id, account.id) as unknown as WaitRow[];
  const name = from.name.toLowerCase();
  const email = from.email.toLowerCase();
  const out: { waitId: string; threadId: string }[] = [];
  for (const w of waits) {
    const who = w.who.trim().toLowerCase();
    const hit = w.email !== null ? w.email.trim().toLowerCase() === email : who !== '' && (name.includes(who) || email.includes(who));
    if (!hit) continue;
    db.prepare('UPDATE waits SET thread_id = ?, arrived_at = ?, acked = 0 WHERE id = ?').run(threadId, now, w.id);
    out.push({ waitId: w.id, threadId });
  }
  return out;
}
