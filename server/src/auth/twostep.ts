// Two-step sign-in: an optional code from an authenticator app (TOTP, RFC 6238: HMAC-SHA1, 6 digits, 30-second steps),
// asked for after the password. When it is turned on the user also gets one-time recovery codes, so that losing the
// phone does not lock them out of their own server.
//
// users.totp_secret holds the app's secret (base32), encrypted with the server key; NULL means two-step sign-in is off.
// users.totp_last_step is the step of the last code accepted, so each code works once. recovery_codes holds the hashes
// of the recovery codes, each with when it was used (NULL: not yet).
import { createHmac, randomBytes, randomInt } from 'node:crypto';
import type { DB } from '../db.ts';
import { decryptSecret, encryptSecret, hashToken } from '../crypto.ts';

const STEP_S = 30;
const DIGITS = 6;
/** Codes from one step either side of now are accepted too, for a phone clock that is a little off. */
const DRIFT = 1;
const RECOVERY_COUNT = 10;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** Recovery codes use lowercase letters and digits without the ones that are easy to misread (0 o 1 l i). */
const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(s: string): Buffer {
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error(`reemail: "${ch}" is not a base32 character`);
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The code an authenticator app shows for a secret at a step (RFC 4226's HOTP with the step as the counter). */
export function totpCode(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = mac[mac.length - 1]! & 15;
  const n = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return String(n).padStart(DIGITS, '0');
}

export function stepAt(ms: number): number {
  return Math.floor(ms / 1000 / STEP_S);
}

/** A new secret for an authenticator app: 160 random bits, base32, as RFC 4226 recommends. */
export function newTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

/** Whether a string is a secret newTotpSecret could have made (the app sends the one it was given back to turn it on). */
export function isTotpSecret(s: string): boolean {
  return /^[A-Z2-7]{32}$/.test(s);
}

/** The otpauth:// address an authenticator app reads from the QR code (Key Uri Format, as Google Authenticator documents it). */
export function otpauthUri(secret: string, email: string, issuer: string): string {
  const label = encodeURIComponent(issuer) + ':' + encodeURIComponent(email);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_S}`;
}

/** The step a 6-digit code matches for this secret around `now`, or null when it matches none. */
export function matchingStep(secret: string, code: string, now: number): number | null {
  const here = stepAt(now);
  for (let d = -DRIFT; d <= DRIFT; d++) if (totpCode(secret, here + d) === code) return here + d;
  return null;
}

/** A typed code as the server compares it: spaces and dashes dropped, lowercase. */
export function normaliseCode(typed: string): string {
  return typed.replace(/[\s-]/g, '').toLowerCase();
}

export function isAppCode(normalised: string): boolean {
  return /^\d{6}$/.test(normalised);
}

function newRecoveryCode(): string {
  let s = '';
  for (let i = 0; i < 8; i++) s += RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)];
  return s.slice(0, 4) + '-' + s.slice(4);
}

/** The sentences for a refused code, which say what kind of code the server took it for. */
export const REFUSED = {
  app: 'That code did not match, so check your authenticator app for a fresh one and try again.',
  recovery: 'That recovery code did not match, so check the spelling or try another one from your list.',
  used: 'That recovery code has already been used, so try another one from your list.',
} as const;

export function twoStepOn(db: DB, userId: string): boolean {
  const row = db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(userId) as { totp_secret: string | null } | undefined;
  if (row === undefined) throw new Error(`reemail: no user ${userId}`);
  return row.totp_secret !== null;
}

/** Turn two-step sign-in on with a secret the user's app has already shown a matching code for. Returns the recovery codes, shown once. */
export function enableTwoStep(db: DB, key: Buffer, userId: string, secret: string, step: number): string[] {
  const codes = Array.from({ length: RECOVERY_COUNT }, newRecoveryCode);
  db.prepare('UPDATE users SET totp_secret = ?, totp_last_step = ? WHERE id = ?').run(encryptSecret(key, secret), step, userId);
  db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
  const insert = db.prepare('INSERT INTO recovery_codes (code_hash, user_id) VALUES (?, ?)');
  for (const c of codes) insert.run(hashToken(normaliseCode(c)), userId);
  return codes;
}

export function disableTwoStep(db: DB, userId: string): void {
  db.prepare('UPDATE users SET totp_secret = NULL, totp_last_step = NULL WHERE id = ?').run(userId);
  db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
}

export function recoveryCodesLeft(db: DB, userId: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL').get(userId) as { n: number }).n;
}

/** null when the code was right; otherwise the sentence saying why it was refused. */
export type CodeCheck = string | null;

/**
 * Check a code typed for a user who has two-step sign-in on, and use it up: an app code for a step at or before the
 * last one accepted is refused (each code works once), and a recovery code is marked used. Call inside a transaction.
 */
export function useCode(db: DB, key: Buffer, userId: string, typed: string, now: number): CodeCheck {
  const row = db.prepare('SELECT totp_secret, totp_last_step FROM users WHERE id = ?').get(userId) as
    { totp_secret: string | null; totp_last_step: number | null } | undefined;
  if (row === undefined || row.totp_secret === null) throw new Error(`reemail: user ${userId} has no two-step sign-in to check a code against`);
  const code = normaliseCode(typed);
  if (isAppCode(code)) {
    const step = matchingStep(decryptSecret(key, row.totp_secret), code, now);
    if (step === null || (row.totp_last_step !== null && step <= row.totp_last_step)) return REFUSED.app;
    db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, userId);
    return null;
  }
  const rc = db.prepare('SELECT used_at FROM recovery_codes WHERE code_hash = ? AND user_id = ?').get(hashToken(code), userId) as
    { used_at: number | null } | undefined;
  if (rc === undefined) return REFUSED.recovery;
  if (rc.used_at !== null) return REFUSED.used;
  db.prepare('UPDATE recovery_codes SET used_at = ? WHERE code_hash = ?').run(now, hashToken(code));
  return null;
}
