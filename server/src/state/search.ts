// Search: threads in any status (spam too) whose subject, or some email's sender or text, holds every word asked for.
import type { DB } from '../db.ts';
import type { ThreadView } from '../types.ts';
import { HttpError, notFound } from '../http/errors.ts';
import { threadsById } from './views.ts';

const MAX_RESULTS = 50;

/** A LIKE pattern that finds `word` anywhere, with LIKE's own characters (and the escape) taken literally. */
function contains(word: string): string {
  return `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * Every whitespace-separated word must appear (ignoring case) in the thread's subject, or in the sender name, sender
 * address or text of one of its emails. Link text in an email's text is plain text between the link markers, so it
 * matches too. This user's threads only, or one account's (a 404 when it is not theirs); newest first; at most 50.
 * SQLite's LIKE ignores case for ASCII letters only.
 */
export function searchThreads(db: DB, userId: string, q: string, accountId: string | undefined): ThreadView[] {
  const text = q.trim();
  if (text.length < 2) throw new HttpError(400, 'Type at least 2 characters to search for.');
  const where = ['t.user_id = ?'];
  const params: string[] = [userId];
  if (accountId !== undefined) {
    if (db.prepare('SELECT 1 FROM mail_accounts WHERE id = ? AND user_id = ?').get(accountId, userId) === undefined) throw notFound('mail account', accountId);
    where.push('t.account_id = ?');
    params.push(accountId);
  }
  for (const word of text.split(/\s+/)) {
    const pattern = contains(word);
    where.push(`(t.subject LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id
      AND (m.from_name LIKE ? ESCAPE '\\' OR m.from_email LIKE ? ESCAPE '\\' OR m.body_text LIKE ? ESCAPE '\\')))`);
    params.push(pattern, pattern, pattern, pattern);
  }
  const ids = (db.prepare(`SELECT t.id FROM threads t WHERE ${where.join(' AND ')} ORDER BY t.date DESC LIMIT ${MAX_RESULTS}`)
    .all(...params) as { id: string }[]).map((r) => r.id);
  return threadsById(db, userId, ids);
}
