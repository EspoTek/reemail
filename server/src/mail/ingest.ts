// Writes fetched mail into the database: messages, threading, thread summaries, and the few triage
// columns the mail engine owns on arrival (new threads, unread, done -> inbox) plus "waiting on" arrivals.
// Every function here is synchronous and runs inside the caller's transaction.
import type { DB } from '../db.ts';
import { newId } from '../crypto.ts';
import type { Person } from '../types.ts';
import { loadAccount } from './connect.ts';
import type { AccountRow } from './connect.ts';
import { PARSER_VERSION } from './parse.ts';
import type { AttachmentInfo, ParsedMessage } from './parse.ts';
import { hasReplyPrefix, normaliseSubject } from './subject.ts';
import { queueOutOfBin } from '../state/mailchanges.ts';

const DAY = 24 * 60 * 60 * 1000;
const SUBJECT_WINDOW = 30 * DAY;
/** IMAP calls the inbox INBOX on every server (RFC 3501), and the engine syncs it by that name. */
const INBOX = 'INBOX';

/**
 * What a folder holds. 'sent': mail you sent, whichever of your addresses it was sent from. 'inbox' and 'folder' (one
 * the owner switched on for the account): mail you received, to sort. 'junk': the account's spam folder, whose mail is
 * shown only by Check spam until Not spam takes it out.
 */
export type FolderRole = 'inbox' | 'sent' | 'folder' | 'junk';

/** One message fetched from a folder. */
export interface FetchedMessage {
  parsed: ParsedMessage;
  folderPath: string;
  role: FolderRole;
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

interface ExistingRow { id: string; thread_id: string; folder_path: string; uidvalidity: number; uid: number; mine: number; status: string }
interface ThreadRow { id: string; status: string; unread: number }

/** Every address of the user's mail accounts, lower case: what "your own addresses" means everywhere in reemail. */
export function ownAddresses(db: DB, userId: string): Set<string> {
  const rows = db.prepare('SELECT email FROM mail_accounts WHERE user_id = ?').all(userId) as { email: string }[];
  return new Set(rows.map((a) => a.email.trim().toLowerCase()));
}

/** The email went to one of your own addresses (To or Cc). */
export function sentToSelf(p: { to: Person[]; cc: Person[] }, own: Set<string>): boolean {
  return [...p.to, ...p.cc].some((r) => own.has(r.email.trim().toLowerCase()));
}

export function ingestMessages(db: DB, account: AccountRow, messages: FetchedMessage[], mode: IngestMode, now: number): IngestResult {
  const changed = new Set<string>();
  const arrivals: IngestResult['arrivals'] = [];
  let changesQueued = false;
  let stored = 0;
  const own = ownAddresses(db, account.user_id);

  for (const m of messages) {
    const p = m.parsed;
    const received = m.role === 'inbox' || m.role === 'folder';
    const existing = db.prepare(`SELECT m.id, m.thread_id, m.folder_path, m.uidvalidity, m.uid, m.mine, t.status FROM messages m
                                 JOIN threads t ON t.id = m.thread_id WHERE m.account_id = ? AND m.message_id = ? LIMIT 1`)
      .get(account.id, p.messageId) as ExistingRow | undefined;
    if (existing) {
      // Known already. Record where it lives now when it is a reply sent from reemail now seen in a folder, a
      // folder read again after its UIDVALIDITY changed, or mail back in INBOX from elsewhere (undo moved it back
      // from the archive, perhaps before reemail recorded that move). Otherwise it is the same mail in a second
      // folder, and it is not new mail: nothing else changes (no unread, no status, no wait arrival)...
      const backInInbox = m.folderPath === INBOX && existing.folder_path !== INBOX;
      if (existing.uid === 0 || backInInbox || (existing.folder_path === m.folderPath && existing.uidvalidity !== m.uidvalidity)) {
        db.prepare('UPDATE messages SET folder_path = ?, uidvalidity = ?, uid = ? WHERE id = ?').run(m.folderPath, m.uidvalidity, m.uid, existing.id);
      }
      // ...unless it is mail you sent to yourself, read from Sent (or sent from reemail) before its delivery to INBOX,
      // or spam taken out of the Junk folder in another mail client. Arriving where you receive mail, it is mail you
      // received like any other.
      if (received && (existing.mine === 1 || existing.status === 'spam')) {
        if (existing.status === 'spam') {
          db.prepare('UPDATE messages SET folder_path = ?, uidvalidity = ?, uid = ? WHERE id = ?').run(m.folderPath, m.uidvalidity, m.uid, existing.id);
        }
        db.prepare('UPDATE messages SET mine = 0 WHERE id = ?').run(existing.id);
        if (receiveInto(db, existing.thread_id, unreadFor(mode, m.seen) === 1, now)) changesQueued = true;
        refreshSummary(db, existing.thread_id, account, now);
        changed.add(existing.thread_id);
        if (mode === 'live') arrivals.push(...matchWaits(db, account, p.from, existing.thread_id, now));
      }
      continue;
    }

    // Yours only when found in Sent. Mail in INBOX was delivered to you, whatever its From says: mail you send
    // yourself, and the notifications a shop or service sends in your own name, are mail to deal with.
    const mine = m.role === 'sent';
    // Mail to sort: all you received, and mail you sent to yourself. Mail you sent only to others is not (the owner,
    // 2026-12-03), so a thread it starts is filed as Done, where a reply brings it back as new mail.
    const toSort = !mine || sentToSelf(p, own);
    const date = p.date ?? m.receivedAt;

    if (m.role === 'junk') {
      // Spam: a thread of its own (it never joins a conversation or brings one back), unread as the server has it, and
      // no wait arrival. Check spam shows it.
      const threadId = newId();
      db.prepare(`INSERT INTO threads (id, user_id, account_id, subject, from_name, from_email, date, snippet,
                    status, bucket_id, due, kicked_at, unread, created_at, updated_at)
                  VALUES (?, ?, ?, '', '', '', 0, '', 'spam', NULL, NULL, NULL, ?, ?, ?)`)
        .run(threadId, account.user_id, account.id, m.seen ? 0 : 1, now, now);
      insertMessage(db, {
        id: newId(), accountId: account.id, threadId, folderPath: m.folderPath, uidvalidity: m.uidvalidity, uid: m.uid,
        parsed: p, date, mine: false, now,
      });
      refreshSummary(db, threadId, account, now);
      changed.add(threadId);
      stored++;
      continue;
    }

    let threadId = findThread(db, account, p, date);
    if (threadId === null) {
      threadId = newId();
      db.prepare(`INSERT INTO threads (id, user_id, account_id, subject, from_name, from_email, date, snippet,
                    status, bucket_id, due, kicked_at, unread, created_at, updated_at)
                  VALUES (?, ?, ?, '', '', '', 0, '', ?, NULL, NULL, NULL, ?, ?, ?)`)
        .run(threadId, account.user_id, account.id, toSort ? 'inbox' : 'done', mine ? 0 : unreadFor(mode, m.seen), now, now);
    } else if (toSort) {
      // Your own email is never unread.
      if (receiveInto(db, threadId, !mine && unreadFor(mode, m.seen) === 1, now)) changesQueued = true;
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

/**
 * Mail received into an existing thread. A reply to something finished (Done) or binned is new again (the owner's
 * call for the Bin, 2026-12-01: otherwise the reply would show on their phone but not in reemail), and so is spam
 * taken out of Junk in another mail client. A thread in a bucket keeps its bucket, due date and kick. True when changes
 * for the mail server were queued.
 */
function receiveInto(db: DB, threadId: string, unreadNow: boolean, now: number): boolean {
  const t = db.prepare('SELECT id, status, unread FROM threads WHERE id = ?').get(threadId) as ThreadRow | undefined;
  if (!t) throw new Error(`reemail: thread ${threadId} vanished while storing a message`);
  const status = t.status === 'done' || t.status === 'trash' || t.status === 'spam' ? 'inbox' : t.status;
  // Its older mail stays in the archive, as in any mail client: undo of that Done no longer brings it back.
  if (t.status === 'done') db.prepare('UPDATE messages SET moved_from = NULL WHERE thread_id = ?').run(threadId);
  const unread = unreadNow ? 1 : t.unread;
  db.prepare('UPDATE threads SET status = ?, unread = ? WHERE id = ?').run(status, unread, threadId);
  // Its older mail goes back out of Trash, so the server emptying its Trash never deletes it.
  return t.status === 'trash' && queueOutOfBin(db, threadId, now);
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
 * A spam thread is never joined: mail that answers spam starts a thread of its own.
 */
export function findThread(db: DB, account: AccountRow, p: ParsedMessage, date: number): string | null {
  const ids = [...new Set([p.inReplyTo, ...p.references].filter((id): id is string => id !== null && id !== ''))];
  if (ids.length > 0) {
    const row = db.prepare(`SELECT m.thread_id FROM messages m JOIN threads t ON t.id = m.thread_id
                            WHERE m.account_id = ? AND t.status <> 'spam' AND m.message_id IN (${ids.map(() => '?').join(',')})
                            ORDER BY m.date DESC LIMIT 1`).get(account.id, ...ids) as { thread_id: string } | undefined;
    if (row) return row.thread_id;
  }

  const child = db.prepare(`SELECT m.thread_id FROM messages m JOIN threads t ON t.id = m.thread_id
                             WHERE m.account_id = ? AND t.status <> 'spam' AND m.in_reply_to = ? ORDER BY m.date LIMIT 1`)
    .get(account.id, p.messageId) as { thread_id: string } | undefined;
  if (child) return child.thread_id;

  if (!hasReplyPrefix(p.subject)) return null;
  const subject = normaliseSubject(p.subject);
  if (subject === '') return null;
  const own = account.email.toLowerCase();
  const people = new Set([p.from, ...p.to, ...p.cc].map(x => x.email.toLowerCase()).filter(e => e !== own));
  if (people.size === 0) return null;
  const candidates = db.prepare("SELECT id, subject FROM threads WHERE account_id = ? AND status <> 'spam' AND date BETWEEN ? AND ? ORDER BY date DESC")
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
 * yours. A thread that so far holds only your own mail shows your latest message, with the person you wrote to
 * as its "from".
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
  db.prepare(`UPDATE threads SET subject = ?, from_name = ?, from_email = ?, snippet = ?, date = ?, updated_at = ? WHERE id = ?`)
    .run(s.subject, s.name, s.email, s.snippet, latest.date, now, threadId);
}

/**
 * Migration 6 (2026-12-02): mail stored as yours because its From was the account's own address, though it was found
 * in INBOX (and perhaps since moved to Archive or Trash), becomes mail you received. Mail found in Sent, or sent from
 * reemail and not yet seen in a folder (uid 0), stays yours.
 */
export function receiveOwnAddressMail(db: DB, now: number): void {
  const where = `m.mine = 1 AND m.uid > 0
    AND m.folder_path NOT IN (SELECT f.path FROM folder_sync f WHERE f.account_id = m.account_id AND f.role = 'sent')`;
  const threads = db.prepare(`SELECT DISTINCT m.thread_id, m.account_id FROM messages m WHERE ${where}`)
    .all() as { thread_id: string; account_id: string }[];
  db.prepare(`UPDATE messages SET mine = 0 WHERE id IN (SELECT m.id FROM messages m WHERE ${where})`).run();
  for (const t of threads) refreshSummary(db, t.thread_id, loadAccount(db, t.account_id), now);
}

/**
 * Migration 8 (the owner, 2026-12-03): a thread in new mail holding only mail you sent, none of it to your own
 * addresses, is filed as Done, as it is now on arrival. A thread in a bucket stays where the owner put it.
 */
export function fileSentToOthers(db: DB, now: number): void {
  const threads = db.prepare(`SELECT t.id, t.user_id FROM threads t WHERE t.status = 'inbox'
                                AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND m.mine = 1)
                                AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND m.mine = 0)`)
    .all() as { id: string; user_id: string }[];
  const messages = db.prepare('SELECT to_json, cc_json FROM messages WHERE thread_id = ?');
  const file = db.prepare("UPDATE threads SET status = 'done', updated_at = ? WHERE id = ?");
  for (const t of threads) {
    const own = ownAddresses(db, t.user_id);
    const rows = messages.all(t.id) as { to_json: string; cc_json: string }[];
    const toSelf = rows.some((r) => sentToSelf({ to: JSON.parse(r.to_json) as Person[], cc: JSON.parse(r.cc_json) as Person[] }, own));
    if (!toSelf) file.run(now, t.id);
  }
}

// ───────────── spam that left Junk ─────────────

/**
 * Spam no longer in the Junk folder (the server emptied it, or another mail client deleted or moved it elsewhere) is
 * forgotten: its spam thread goes, and so does any undo or redo step that names it, since the email it would bring back
 * is gone. Mail moved from Junk to INBOX or a switched-on folder comes back as new mail when that folder is read.
 * `present`: every UID in the folder now. Returns the ids of the threads that went.
 */
export function forgetGoneSpam(db: DB, account: AccountRow, path: string, uidvalidity: number, present: Set<number>): string[] {
  const rows = db.prepare(`SELECT m.thread_id, m.uidvalidity, m.uid FROM messages m JOIN threads t ON t.id = m.thread_id
                           WHERE m.account_id = ? AND t.status = 'spam' AND m.folder_path = ? AND m.uid > 0`)
    .all(account.id, path) as { thread_id: string; uidvalidity: number; uid: number }[];
  const gone = [...new Set(rows.filter(r => r.uidvalidity !== uidvalidity || !present.has(r.uid)).map(r => r.thread_id))];
  for (const id of gone) {
    db.prepare('DELETE FROM history WHERE user_id = ? AND instr(changes_json, ?) > 0').run(account.user_id, JSON.stringify(id));
    db.prepare('DELETE FROM threads WHERE id = ?').run(id);
  }
  return gone;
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
