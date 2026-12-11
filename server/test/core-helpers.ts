// Shared by the core-*.test.ts files: an app on an in-memory database with a fake mail engine.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { openMemoryDb, type DB } from '../src/db.ts';
import type { Config } from '../src/config.ts';
import type { Ctx } from '../src/context.ts';
import type { AccountSettings, ConnectionTest, MailEngine } from '../src/types.ts';
import { createHub } from '../src/events.ts';
import { buildApp } from '../src/http/app.ts';
import { createClaimToken } from '../src/auth/tokens.ts';
import { encryptSecret, newId } from '../src/crypto.ts';
import type { DiscoverDeps } from '../src/setup/discover.ts';

export const PUBLIC_URL = 'http://reemail.test';

export interface FakeEngine extends MailEngine {
  calls: string[];
  nextTest: ConnectionTest;
  /** What the mail server lists as folders that can be switched on; 'offline' when the account is not connected. */
  folders: { path: string; label: string }[] | 'offline';
}

export function fakeEngine(): FakeEngine {
  const engine: FakeEngine = {
    calls: [],
    nextTest: { imap: { ok: true }, smtp: { ok: true } },
    folders: 'offline',
    async start() {},
    async stop() {},
    accountAdded(id) { engine.calls.push(`added:${id}`); },
    async accountRemoved(id) { engine.calls.push(`removed:${id}`); },
    async testConnection(s: AccountSettings) {
      engine.calls.push(`test:${s.email}`);
      return engine.nextTest;
    },
    async sendReply() { throw new Error('the fake engine does not send'); },
    async forward() { throw new Error('the fake engine does not send'); },
    async compose() { throw new Error('the fake engine does not send'); },
    async fetchSource() { throw new Error('the fake engine has no mail server'); },
    async searchServer() { throw new Error('the fake engine has no mail server'); },
    async openFound() { throw new Error('the fake engine has no mail server'); },
    async keepFound() { throw new Error('the fake engine has no mail server'); },
    changesQueued(id) { engine.calls.push(`changes:${id}`); },
    async listFolders() {
      if (engine.folders === 'offline') throw Object.assign(new Error('offline'), { statusCode: 503 });
      return engine.folders;
    },
    foldersChanged(id) { engine.calls.push(`folders:${id}`); },
  };
  return engine;
}

const noNetwork: DiscoverDeps = {
  fetch: async () => { throw new Error('test: no network'); },
  resolveMx: async () => { throw new Error('test: no DNS'); },
};

export interface TestApp {
  app: FastifyInstance;
  ctx: Ctx;
  db: DB;
  engine: FakeEngine;
}

export async function makeApp(discover: DiscoverDeps = noNetwork): Promise<TestApp> {
  const db = openMemoryDb();
  const config: Config = { dataDir: tmpdir(), secretKey: randomBytes(32), host: '127.0.0.1', port: 0, publicUrl: PUBLIC_URL };
  const webDir = mkdtempSync(join(tmpdir(), 'reemail-web-'));
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>reemail</title>');
  const engine = fakeEngine();
  const ctx: Ctx = {
    db, config, engine, hub: createHub(), discover,
    paths: { webDir, toolsDir: mkdtempSync(join(tmpdir(), 'reemail-tools-')) },
    version: '0.0.0-test',
  };
  const app = await buildApp(ctx, false);
  return { app, ctx, db, engine };
}

export function sessionCookie(res: LightMyRequestResponse): string {
  const c = res.cookies.find((x) => x.name === 'reemail_session');
  if (c === undefined) throw new Error(`no session cookie in response ${res.statusCode}: ${res.body}`);
  return `reemail_session=${c.value}`;
}

/** Claim the server as its owner. Returns the session cookie header and the user id. */
export async function owner(t: TestApp): Promise<{ cookie: string; userId: string }> {
  const { token } = createClaimToken(t.db);
  const res = await t.app.inject({
    method: 'POST', url: '/api/auth/owner', headers: { origin: PUBLIC_URL },
    payload: { claim: token, name: 'Sam Owner', email: 'sam@example.test', password: 'correct horse battery' },
  });
  if (res.statusCode !== 200) throw new Error(`owner claim failed: ${res.body}`);
  return { cookie: sessionCookie(res), userId: res.json().id };
}

/** A same-origin request as the web app makes it. */
export function call(t: TestApp, cookie: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) {
  return t.app.inject({ method, url, headers: { cookie, origin: PUBLIC_URL }, ...(payload === undefined ? {} : { payload }) });
}

export function seedAccount(t: TestApp, userId: string, email = 'work@example.test'): string {
  const id = newId();
  const enc = encryptSecret(t.ctx.config.secretKey, 'not-a-real-password');
  t.db.prepare(`INSERT INTO mail_accounts (id, user_id, email, name, position, imap_host, imap_port, imap_tls, imap_username, imap_password_enc,
      smtp_host, smtp_port, smtp_tls, smtp_username, smtp_password_enc, created_at, sync_state, sync_error, last_sync_at, sent_path)
    VALUES (?, ?, ?, 'Sam', 0, 'imap.example.test', 993, 'tls', ?, ?, 'smtp.example.test', 465, 'tls', ?, ?, ?, 'ok', NULL, NULL, NULL)`)
    .run(id, userId, email, email, enc, email, enc, Date.now());
  return id;
}

let uid = 0;

/** A message as the mail engine stores it. */
export function seedMessage(t: TestApp, accountId: string, threadId: string, body: string, date: number): string {
  const id = newId();
  uid += 1;
  t.db.prepare(`INSERT INTO messages (id, account_id, thread_id, folder_path, uidvalidity, uid, message_id, in_reply_to, references_json,
      subject, from_name, from_email, to_json, cc_json, date, body_text, snippet, attachments_json, mine, created_at)
    VALUES (?, ?, ?, 'INBOX', 1, ?, ?, NULL, '[]', 'Re: Invoice 42', 'Jules Vendor', 'jules@vendor.test', '[]', '[]', ?, ?, ?, '[]', 0, ?)`)
    .run(id, accountId, threadId, uid, `${id}@vendor.test`, date, body, body.slice(0, 140), Date.now());
  return id;
}

/** A new, unread thread from someone else, with one message, as the mail engine creates it. */
export function seedThread(t: TestApp, userId: string, accountId: string, subject = 'Re: Fwd: Invoice 42'): string {
  const id = newId();
  const now = Date.now();
  t.db.prepare(`INSERT INTO threads (id, user_id, account_id, subject, from_name, from_email, date, snippet,
      status, bucket_id, due, kicked_at, unread, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'Jules Vendor', 'jules@vendor.test', ?, 'Please pay', 'inbox', NULL, NULL, NULL, 1, ?, ?)`)
    .run(id, userId, accountId, subject, now, now, now);
  seedMessage(t, accountId, id, 'Please pay invoice 42.', now);
  return id;
}

export function row(t: TestApp, table: string, id: string): Record<string, unknown> {
  const r = t.db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
  if (r === undefined) throw new Error(`no ${table} row ${id}`);
  return r as Record<string, unknown>;
}
