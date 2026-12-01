// Tokens for the owner claim and for agents. Only hashes are stored.
//
// Agent tokens form a chain: the one-time setup token the user hands to their agent, then the refresh and
// access tokens issued from it. The tokens table has no chain column, so every token in a chain carries the
// same label, "chain:<id>", and revoking a chain deletes every token with that label.
import type { DB } from '../db.ts';
import { tx } from '../db.ts';
import { hashToken, newId, newToken } from '../crypto.ts';
import { HttpError } from '../http/errors.ts';

const MINUTE = 60_000;
export const CLAIM_TTL = 24 * 60 * MINUTE;
export const SETUP_TTL = 30 * MINUTE;
export const REFRESH_TTL = 30 * MINUTE;
export const ACCESS_TTL = 60 * MINUTE;

export type Scope = 'setup' | 'full';

interface TokenRow {
  token_hash: string;
  user_id: string | null;
  kind: 'claim' | 'setup' | 'refresh' | 'access';
  scope: Scope;
  label: string;
  created_at: number;
  expires_at: number;
  used_at: number | null;
}

function insert(db: DB, kind: TokenRow['kind'], userId: string | null, scope: Scope, label: string, ttl: number): { token: string; expiresAt: number } {
  const prefix = { claim: 'rc', setup: 'rs', refresh: 'rr', access: 'ra' }[kind];
  const token = newToken(prefix);
  const now = Date.now();
  db.prepare('INSERT INTO tokens (token_hash, user_id, kind, scope, label, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
    .run(hashToken(token), userId, kind, scope, label, now, now + ttl);
  return { token, expiresAt: now + ttl };
}

function pruneExpired(db: DB): void {
  db.prepare('DELETE FROM tokens WHERE expires_at < ?').run(Date.now());
}

/** The one-time link that lets the first person create the owner account. */
export function createClaimToken(db: DB): { token: string; expiresAt: number } {
  pruneExpired(db);
  return insert(db, 'claim', null, 'full', 'owner claim', CLAIM_TTL);
}

/** Use up a claim token. Throws a 403 when it is unknown, used or expired. Call inside the owner-creating transaction. */
export function consumeClaimToken(db: DB, token: string): void {
  const row = db.prepare("SELECT * FROM tokens WHERE token_hash = ? AND kind = 'claim'").get(hashToken(token)) as TokenRow | undefined;
  if (row === undefined || row.used_at !== null || row.expires_at <= Date.now()) {
    throw new HttpError(403, 'This setup link is not valid any more; restart the server to get a new one in its log.');
  }
  db.prepare("DELETE FROM tokens WHERE kind = 'claim'").run();
}

/** A one-time setup token for an agent: scope 'setup', valid 30 minutes. */
/** A new one-time setup token. Any earlier setup token this user has not used yet stops working. */
export function createSetupToken(db: DB, userId: string): { token: string; expiresAt: number } {
  pruneExpired(db);
  return tx(db, () => {
    db.prepare("DELETE FROM tokens WHERE user_id = ? AND kind = 'setup' AND used_at IS NULL").run(userId);
    return insert(db, 'setup', userId, 'setup', `chain:${newId()}`, SETUP_TTL);
  });
}

export interface TokenGrant {
  access_token: string;
  refresh_token: string;
  token_type: 'Bearer';
  expires_in: number;
  scope: Scope;
}

/**
 * Exchange a setup or refresh token (single use) for an access token and a new refresh token.
 * Presenting a token that was already used revokes its whole chain: someone else may hold a copy.
 */
export function exchangeToken(db: DB, presented: string): TokenGrant {
  const outcome = tx(db, (): { refused: string } | { grant: TokenGrant } => {
    const row = db.prepare("SELECT * FROM tokens WHERE token_hash = ? AND kind IN ('setup', 'refresh')").get(hashToken(presented)) as TokenRow | undefined;
    if (row === undefined) return { refused: 'This token is not recognised. Ask the user to create a new setup token in reemail.' };
    if (row.used_at !== null) {
      db.prepare('DELETE FROM tokens WHERE label = ?').run(row.label);
      return { refused: 'This token was already used once, so every token issued from it has been revoked. Ask the user to create a new setup token in reemail.' };
    }
    if (row.expires_at <= Date.now()) return { refused: 'This token has expired. Ask the user to create a new setup token in reemail.' };
    if (row.user_id === null) throw new Error(`reemail: ${row.kind} token without a user`);
    db.prepare('UPDATE tokens SET used_at = ? WHERE token_hash = ?').run(Date.now(), row.token_hash);
    const access = insert(db, 'access', row.user_id, row.scope, row.label, ACCESS_TTL);
    const refresh = insert(db, 'refresh', row.user_id, row.scope, row.label, REFRESH_TTL);
    return {
      grant: {
        access_token: access.token, refresh_token: refresh.token, token_type: 'Bearer',
        expires_in: ACCESS_TTL / 1000, scope: row.scope,
      } satisfies TokenGrant,
    };
  });
  // Thrown after the transaction so that a revocation is committed, not rolled back.
  if ('refused' in outcome) throw new HttpError(400, outcome.refused);
  return outcome.grant;
}

/** The user and scope behind a Bearer access token. Throws a 401 when it is unknown or expired. */
export function verifyAccessToken(db: DB, token: string): { userId: string; scope: Scope } {
  const row = db.prepare("SELECT * FROM tokens WHERE token_hash = ? AND kind = 'access'").get(hashToken(token)) as TokenRow | undefined;
  if (row === undefined || row.expires_at <= Date.now()) {
    throw new HttpError(401, 'This access token is unknown or has expired; exchange your refresh token at /api/auth/token for a new one.');
  }
  if (row.user_id === null) throw new Error('reemail: access token without a user');
  return { userId: row.user_id, scope: row.scope };
}
