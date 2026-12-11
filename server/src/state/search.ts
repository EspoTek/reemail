// Search: threads in any status (spam too) where every word asked for is in the subject, or in one of the emails'
// subject, sender, recipients (To and Cc), text or file names.
import type { DB } from '../db.ts';
import type { ThreadView } from '../types.ts';
import { HttpError, notFound } from '../http/errors.ts';
import { threadsById } from './views.ts';

const MAX_RESULTS = 50;

/** A LIKE pattern that finds `word` anywhere, with LIKE's own characters (and the escape) taken literally. */
function contains(word: string): string {
  return `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** The words a search is for, split at whitespace: every one must match. 400 when there are fewer than 2 characters. */
export function searchWords(q: string): string[] {
  const text = q.trim();
  if (text.length < 2) throw new HttpError(400, 'Type at least 2 characters to search for.');
  return text.split(/\s+/);
}

/** A search scoped to one mail account: a 404 when it is not this user's. */
export function checkAccount(db: DB, userId: string, accountId: string): void {
  if (db.prepare('SELECT 1 FROM mail_accounts WHERE id = ? AND user_id = ?').get(accountId, userId) === undefined) throw notFound('mail account', accountId);
}

/**
 * Every whitespace-separated word must appear (ignoring case) in the thread's subject, or in one of its emails' subject,
 * sender name or address, the name or address of someone in To or Cc, text, or the name of an attached file. Each word
 * can match a different email or field. Link text in an email's text is plain text between the link markers, so it
 * matches too. Recipients and files are matched field by field (not as raw JSON), so a word like "email" or "size"
 * does not match the JSON's keys. This user's threads only, or one account's (a 404 when it is not theirs); newest
 * first; at most 50. SQLite's LIKE ignores case for ASCII letters only.
 */
export function searchThreads(db: DB, userId: string, q: string, accountId: string | undefined): ThreadView[] {
  const words = searchWords(q);
  const where = ['t.user_id = :user'];
  const params: Record<string, string> = { user: userId };
  if (accountId !== undefined) {
    checkAccount(db, userId, accountId);
    where.push('t.account_id = :account');
    params['account'] = accountId;
  }
  words.forEach((word, i) => {
    // :wN finds the word in a field. :jN finds it in a column of JSON written by JSON.stringify, which escapes
    // character by character: a field holding the word means the JSON holds the word escaped the same way. That
    // cheap test on the whole column comes first, so json_each only unpacks the few emails that can match.
    params[`w${i}`] = contains(word);
    params[`j${i}`] = contains(JSON.stringify(word).slice(1, -1));
    const like = (column: string) => `${column} LIKE :w${i} ESCAPE '\\'`;
    const inJson = (json: string, alias: string, keys: string[]) =>
      `(${json} LIKE :j${i} ESCAPE '\\' AND EXISTS (SELECT 1 FROM json_each(${json}) ${alias} WHERE ${keys.map((k) => like(`${alias}.value->>'${k}'`)).join(' OR ')}))`;
    const fields = [
      like('m.subject'), like('m.from_name'), like('m.from_email'), like('m.body_text'),
      inJson('m.to_json', 'p', ['name', 'email']), inJson('m.cc_json', 'p', ['name', 'email']),
      inJson('m.attachments_json', 'a', ['filename']),
    ];
    where.push(`(${like('t.subject')} OR EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND (${fields.join(' OR ')})))`);
  });
  const ids = (db.prepare(`SELECT t.id FROM threads t WHERE ${where.join(' AND ')} ORDER BY t.date DESC LIMIT ${MAX_RESULTS}`)
    .all(params) as { id: string }[]).map((r) => r.id);
  return threadsById(db, userId, ids);
}
