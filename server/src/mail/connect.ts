// Connections to the mail servers: account rows, IMAP clients, SMTP transports, and errors people can read.
import type { ConnectionOptions } from 'node:tls';
import { ImapFlow } from 'imapflow';
import { createTransport } from 'nodemailer';
import type { DB } from '../db.ts';
import { decryptSecret } from '../crypto.ts';
import type { AccountSettings } from '../types.ts';

export interface AccountRow {
  id: string;
  user_id: string;
  email: string;
  name: string;
  imap_host: string;
  imap_port: number;
  imap_tls: 'tls' | 'starttls';
  imap_username: string;
  imap_password_enc: string;
  smtp_host: string;
  smtp_port: number;
  smtp_tls: 'tls' | 'starttls';
  smtp_username: string;
  smtp_password_enc: string;
  sync_state: 'new' | 'syncing' | 'ok' | 'error';
  sync_error: string | null;
  last_sync_at: number | null;
  sent_path: string | null;
  archive_path: string | null;
  trash_path: string | null;
  junk_path: string | null;
}

export type ServerSettings = AccountSettings['imap'];

export function loadAccount(db: DB, accountId: string): AccountRow {
  const row = db.prepare('SELECT * FROM mail_accounts WHERE id = ?').get(accountId) as AccountRow | undefined;
  if (!row) throw new Error(`reemail: mail account ${accountId} not found`);
  return row;
}

export function accountServers(row: AccountRow, secretKey: Buffer): { imap: ServerSettings; smtp: ServerSettings } {
  return {
    imap: { host: row.imap_host, port: row.imap_port, tls: row.imap_tls, username: row.imap_username, password: decryptSecret(secretKey, row.imap_password_enc) },
    smtp: { host: row.smtp_host, port: row.smtp_port, tls: row.smtp_tls, username: row.smtp_username, password: decryptSecret(secretKey, row.smtp_password_enc) },
  };
}

/**
 * ImapFlow reports some refused commands (a move among them) by returning false and logging the server's error at
 * warn level instead of throwing it. Every client gets this logger, which keeps only that error so `orRefusal` can
 * throw it with the server's reason. Nothing is logged, as with `logger: false`.
 */
class RefusalLog {
  last: Error | null = null;
  warn(entry: { err?: unknown }): void {
    if (entry.err instanceof Error) this.last = entry.err;
  }
  /** Only warn is taken, so ImapFlow skips building debug entries (it would otherwise serialise every command). */
  isLevelEnabled(level: string): boolean {
    return level === 'warn';
  }
  // Without error and fatal ImapFlow writes its errors to the console; the engine reports the ones that matter itself.
  trace(): void {}
  debug(): void {}
  info(): void {}
  error(): void {}
  fatal(): void {}
}
const refusalLogs = new WeakMap<ImapFlow, RefusalLog>();

/** Runs an ImapFlow call that returns false when the server refuses it, and throws the server's error instead. */
export async function orRefusal<T>(client: ImapFlow, call: () => Promise<T | false>): Promise<T> {
  const log = refusalLogs.get(client);
  if (log === undefined) throw new Error('reemail: this IMAP client was not made by imapClient()');
  log.last = null;
  const out = await call();
  if (out !== false && out !== undefined) return out;
  throw log.last ?? userFacing('The mail server refused it without saying why.');
}

/**
 * An IMAP client. `tls` is extra TLS options, empty in production; tests use it to trust a local test
 * server. 'starttls' must upgrade: a server that does not offer STARTTLS is refused rather than used in clear text.
 *
 * `silenceMs` is how long the server may say nothing while a command waits for its answer before the connection is
 * taken as dead and fails. A connection dropped somewhere on the way says nothing at all, so this is how such a
 * connection is noticed; ImapFlow's own 5 minutes kept a request waiting behind one until Cloudflare gave up on it
 * (seen 2026-12-07). IDLE is renewed at half of it, so a connection that died while idling is noticed too.
 */
export function imapClient(s: ServerSettings, tls: ConnectionOptions, timeoutMs: number, silenceMs: number): ImapFlow {
  const log = new RefusalLog();
  const client = new ImapFlow({
    host: s.host,
    port: s.port,
    secure: s.tls === 'tls',
    doSTARTTLS: s.tls === 'starttls',
    auth: { user: s.username, pass: s.password },
    tls,
    logger: log,
    clientInfo: { name: 'reemail' },
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: silenceMs,
    // IDLE starts soon after the last command and is renewed well inside the socket timeout.
    autoIdleDelay: 2_000,
    maxIdleTime: silenceMs / 2,
  });
  refusalLogs.set(client, log);
  return client;
}

export function smtpTransport(s: ServerSettings, tls: ConnectionOptions, timeoutMs: number) {
  return createTransport({
    host: s.host,
    port: s.port,
    secure: s.tls === 'tls',
    requireTLS: s.tls === 'starttls',
    auth: { user: s.username, pass: s.password },
    tls,
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: 2 * timeoutMs,
  });
}

/** Rejects with a timeout error (code ETIMEDOUT) if `work` takes longer than `ms`; `onTimeout` cleans up. */
export async function withTimeout<T>(ms: number, work: Promise<T>, onTimeout: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(Object.assign(new Error(`no answer within ${ms / 1000} seconds`), { code: 'ETIMEDOUT' }));
    }, ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** An error whose message is already written for the person reading it (shown as the account's sync error). */
export function userFacing(message: string, cause?: unknown): Error & { userFacing: true } {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { userFacing: true as const });
}

interface ErrorFields { userFacing?: unknown; code?: unknown; authenticationFailed?: unknown; responseText?: unknown; response?: unknown; responseCode?: unknown }

const TLS_CODE = /^(ERR_SSL|ERR_TLS|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_|HOSTNAME_MISMATCH|ERR_STARTTLS)/;

/** One sentence that tells a person what went wrong talking to a mail server. */
export function describeError(err: unknown, kind: 'IMAP' | 'SMTP', host: string, port: number): string {
  if (!(err instanceof Error)) return `The ${kind} server ${host} failed: ${String(err)}`;
  const e = err as Error & ErrorFields;
  if (e.userFacing === true) return e.message;
  const code = typeof e.code === 'string' ? e.code : '';
  const detail = typeof e.responseText === 'string' && e.responseText ? e.responseText : typeof e.response === 'string' && e.response ? e.response : e.message;
  if (e.authenticationFailed === true || code === 'EAUTH' || code === 'AUTHENTICATIONFAILED') {
    return `The ${kind} server ${host} did not accept the username or password (${detail}).`;
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `Can't find the ${kind} server ${host}; check the server name.`;
  if (code === 'ECONNREFUSED') return `The ${kind} server ${host} refused the connection on port ${port}; check the port.`;
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return `Can't reach the ${kind} server ${host} from here.`;
  if (['ETIMEDOUT', 'ETIMEOUT', 'CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT'].includes(code)) {
    return `The ${kind} server ${host} did not answer on port ${port}.`;
  }
  if (TLS_CODE.test(code) || /wrong version number|certificate|ssl|tls/i.test(e.message)) {
    return `Couldn't make a secure connection to the ${kind} server ${host} on port ${port} (${e.message}); check the port and whether it uses TLS or STARTTLS.`;
  }
  return `The ${kind} server ${host} reported a problem: ${detail}`;
}
