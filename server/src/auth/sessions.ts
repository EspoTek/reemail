// Cookie sign-ins for the web app and the desktop apps. Only the token hash is stored.
import type { FastifyReply } from 'fastify';
import type { Config } from '../config.ts';
import type { DB } from '../db.ts';
import { hashToken, newToken } from '../crypto.ts';

export const SESSION_COOKIE = 'reemail_session';
const DAY = 86_400_000;
const SESSION_TTL = 90 * DAY;

interface SessionRow {
  token_hash: string;
  user_id: string;
  expires_at: number;
}

function setCookie(config: Config, reply: FastifyReply, token: string): void {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: config.publicUrl.startsWith('https://'),
    maxAge: SESSION_TTL / 1000,
  });
}

export function startSession(db: DB, config: Config, reply: FastifyReply, userId: string, userAgent: string): void {
  const token = newToken('ss');
  const now = Date.now();
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?)')
    .run(hashToken(token), userId, now, now + SESSION_TTL, userAgent);
  setCookie(config, reply, token);
}

/** The user behind a session cookie, renewing the session (at most once a day) as it is used. Undefined when it is unknown or expired. */
export function sessionUser(db: DB, config: Config, reply: FastifyReply, token: string): string | undefined {
  const hash = hashToken(token);
  const row = db.prepare('SELECT token_hash, user_id, expires_at FROM sessions WHERE token_hash = ?').get(hash) as SessionRow | undefined;
  const now = Date.now();
  if (row === undefined || row.expires_at <= now) return undefined;
  if (row.expires_at - now < SESSION_TTL - DAY) {
    db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(now + SESSION_TTL, hash);
    setCookie(config, reply, token);
  }
  return row.user_id;
}

export function endSession(db: DB, reply: FastifyReply, token: string): void {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
}
