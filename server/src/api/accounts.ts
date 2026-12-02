// Mail accounts: the service (shared by the REST routes and the MCP tools) and the REST routes.
import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import type { Ctx } from '../context.ts';
import { tx } from '../db.ts';
import { decryptSecret, encryptSecret, newId } from '../crypto.ts';
import type { AccountSettings as Settings, AccountView, ConnectionTest } from '../types.ts';
import { authOf } from '../auth/guard.ts';
import { HttpError, notFound } from '../http/errors.ts';
import { accountView, accounts, accountsEvent, undoEvent, type AccountRow } from '../state/views.ts';
import { clearHistory } from '../state/history.ts';
import { IdParam, AccountPatch, AccountSettings, AccountViewSchema, ConnectionTestSchema, ErrorSchema, jsonSchema } from './schemas.ts';

export type Patch = z.infer<typeof AccountPatch>;

function ownAccount(ctx: Ctx, userId: string, id: string): AccountRow {
  const row = ctx.db.prepare('SELECT * FROM mail_accounts WHERE id = ? AND user_id = ?').get(id, userId) as AccountRow | undefined;
  if (row === undefined) throw notFound('mail account', id);
  return row;
}

function requireNewEmail(ctx: Ctx, userId: string, email: string, exceptId: string | null): void {
  const clash = ctx.db.prepare('SELECT id FROM mail_accounts WHERE user_id = ? AND email = ? COLLATE NOCASE').get(userId, email) as { id: string } | undefined;
  if (clash !== undefined && clash.id !== exceptId) throw new HttpError(409, `There is already an account for ${email}.`);
}

function clean(settings: Settings): Settings {
  const name = settings.name.trim();
  if (name === '') throw new HttpError(400, 'The sender name cannot be blank.');
  const server = (s: Settings['imap']) => ({ host: s.host.trim(), port: s.port, tls: s.tls, username: s.username.trim(), password: s.password });
  return { email: settings.email.trim(), name, imap: server(settings.imap), smtp: server(settings.smtp) };
}

function failed(test: ConnectionTest): string | null {
  const parts: string[] = [];
  if (!test.imap.ok) parts.push(`IMAP: ${test.imap.error.replace(/\.$/, "")}`);
  if (!test.smtp.ok) parts.push(`SMTP: ${test.smtp.error.replace(/\.$/, "")}`);
  return parts.length === 0 ? null : `The connection test failed (${parts.join('; ')}), so nothing was saved.`;
}

async function requirePassingTest(ctx: Ctx, settings: Settings): Promise<void> {
  const test = await ctx.engine.testConnection(settings);
  const problem = failed(test);
  if (problem !== null) throw new HttpError(422, problem, { test });
}

function publishAccounts(ctx: Ctx, userId: string): void {
  ctx.hub.publish(userId, [accountsEvent(ctx.db, userId)]);
}

export function listAccounts(ctx: Ctx, userId: string): AccountView[] {
  return accounts(ctx.db, userId);
}

export function testAccount(ctx: Ctx, settings: Settings): Promise<ConnectionTest> {
  return ctx.engine.testConnection(clean(settings));
}

export async function addAccount(ctx: Ctx, userId: string, input: Settings): Promise<AccountView> {
  const settings = clean(input);
  requireNewEmail(ctx, userId, settings.email, null);
  await requirePassingTest(ctx, settings);
  const id = newId();
  const key = ctx.config.secretKey;
  tx(ctx.db, () => {
    requireNewEmail(ctx, userId, settings.email, null);
    const { next } = ctx.db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM mail_accounts WHERE user_id = ?').get(userId) as { next: number };
    ctx.db.prepare(`INSERT INTO mail_accounts (id, user_id, email, name, position,
        imap_host, imap_port, imap_tls, imap_username, imap_password_enc,
        smtp_host, smtp_port, smtp_tls, smtp_username, smtp_password_enc,
        created_at, sync_state, sync_error, last_sync_at, sent_path)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', NULL, NULL, NULL)`).run(
      id, userId, settings.email, settings.name, next,
      settings.imap.host, settings.imap.port, settings.imap.tls, settings.imap.username, encryptSecret(key, settings.imap.password),
      settings.smtp.host, settings.smtp.port, settings.smtp.tls, settings.smtp.username, encryptSecret(key, settings.smtp.password),
      Date.now(),
    );
  });
  ctx.engine.accountAdded(id);
  publishAccounts(ctx, userId);
  return accountView(ownAccount(ctx, userId, id));
}

function storedSettings(ctx: Ctx, row: AccountRow): Settings {
  const key = ctx.config.secretKey;
  return {
    email: row.email,
    name: row.name,
    imap: { host: row.imap_host, port: row.imap_port, tls: row.imap_tls, username: row.imap_username, password: decryptSecret(key, row.imap_password_enc) },
    smtp: { host: row.smtp_host, port: row.smtp_port, tls: row.smtp_tls, username: row.smtp_username, password: decryptSecret(key, row.smtp_password_enc) },
  };
}

/** Change an account's name, address or connection settings. Connection changes are tested first, then the account reconnects. */
export async function updateAccount(ctx: Ctx, userId: string, id: string, patch: Patch): Promise<AccountView> {
  if (patch.email === undefined && patch.name === undefined && patch.imap === undefined && patch.smtp === undefined) {
    throw new HttpError(400, 'Send at least one of email, name, imap or smtp to change.');
  }
  const current = storedSettings(ctx, ownAccount(ctx, userId, id));
  const next = clean({
    email: patch.email ?? current.email,
    name: patch.name ?? current.name,
    imap: { ...current.imap, ...patch.imap },
    smtp: { ...current.smtp, ...patch.smtp },
  });
  requireNewEmail(ctx, userId, next.email, id);
  const reconnect = JSON.stringify([next.imap, next.smtp]) !== JSON.stringify([current.imap, current.smtp]);
  if (reconnect) await requirePassingTest(ctx, next);
  const key = ctx.config.secretKey;
  if (reconnect) await ctx.engine.accountRemoved(id);
  ctx.db.prepare(`UPDATE mail_accounts SET email = ?, name = ?,
      imap_host = ?, imap_port = ?, imap_tls = ?, imap_username = ?, imap_password_enc = ?,
      smtp_host = ?, smtp_port = ?, smtp_tls = ?, smtp_username = ?, smtp_password_enc = ?
    WHERE id = ? AND user_id = ?`).run(
    next.email, next.name,
    next.imap.host, next.imap.port, next.imap.tls, next.imap.username, encryptSecret(key, next.imap.password),
    next.smtp.host, next.smtp.port, next.smtp.tls, next.smtp.username, encryptSecret(key, next.smtp.password),
    id, userId,
  );
  if (reconnect) ctx.engine.accountAdded(id);
  publishAccounts(ctx, userId);
  return accountView(ownAccount(ctx, userId, id));
}

/**
 * Disconnect an account and delete it from reemail with its threads, buckets and waits (the mail server is not touched).
 * The undo and redo lists are cleared too: their steps may refer to the rows that went with the account.
 */
export async function removeAccount(ctx: Ctx, userId: string, id: string): Promise<void> {
  ownAccount(ctx, userId, id);
  await ctx.engine.accountRemoved(id);
  tx(ctx.db, () => {
    ctx.db.prepare('DELETE FROM mail_accounts WHERE id = ? AND user_id = ?').run(id, userId);
    clearHistory(ctx.db, userId);
  });
  ctx.hub.publish(userId, [accountsEvent(ctx.db, userId), undoEvent(ctx.db, userId), { type: 'resync' }]);
}

export function accountRoutes(app: FastifyInstance, ctx: Ctx): void {
  const account = jsonSchema(AccountViewSchema, 'output');
  const error = jsonSchema(ErrorSchema, 'output');
  const params = jsonSchema(IdParam);

  app.get('/api/accounts', {
    config: { auth: 'setup' },
    schema: {
      tags: ['accounts'],
      summary: 'List mail accounts',
      description: 'Every mail account in reemail with its sync state. Passwords are never returned.',
      response: { 200: { type: 'array', items: account } },
    },
  }, async (request) => listAccounts(ctx, authOf(request).userId));

  app.post('/api/accounts/test', {
    config: { auth: 'setup' },
    schema: {
      tags: ['accounts'],
      summary: 'Test IMAP and SMTP settings without saving them',
      description: 'Logs in to the IMAP and SMTP servers with these settings and reports each result. Nothing is saved and no mail is sent.',
      body: jsonSchema(AccountSettings),
      response: { 200: jsonSchema(ConnectionTestSchema, 'output'), '4xx': error },
    },
  }, async (request) => testAccount(ctx, request.body as Settings));

  app.post('/api/accounts', {
    config: { auth: 'setup' },
    schema: {
      tags: ['accounts'],
      summary: 'Add a mail account',
      description: 'Tests the IMAP and SMTP settings first and refuses with 422 (including the test result) if either fails. On success the account is saved with its passwords encrypted, starts syncing, and is returned. reemail never deletes mail on the server. It files the email it sends in Sent, moves a thread\'s INBOX mail to Archive for Done and to Trash for Bin, moves an email from Junk to INBOX for Not spam (undo moves any of these back), and marks mail read in reemail as read on the server.',
      body: jsonSchema(AccountSettings),
      response: { 200: account, '4xx': error },
    },
  }, async (request) => addAccount(ctx, authOf(request).userId, request.body as Settings));

  app.patch('/api/accounts/:id', {
    config: { auth: 'setup' },
    schema: {
      tags: ['accounts'],
      summary: 'Change a mail account',
      description: 'Send only what changes: name, email, or any IMAP or SMTP settings including passwords. Changed connection settings are tested first (422 with the test result if they fail), then the account reconnects.',
      params,
      body: jsonSchema(AccountPatch),
      response: { 200: account, '4xx': error },
    },
  }, async (request) => updateAccount(ctx, authOf(request).userId, (request.params as { id: string }).id, request.body as Patch));

  app.delete('/api/accounts/:id', {
    config: { auth: 'setup' },
    schema: {
      tags: ['accounts'],
      summary: 'Remove a mail account',
      description: 'Confirm with the user first. Disconnects the account and deletes it from reemail together with its sorted threads, its buckets and its waits. Mail on the server is not touched.',
      params,
      response: { '4xx': error },
    },
  }, async (request) => {
    await removeAccount(ctx, authOf(request).userId, (request.params as { id: string }).id);
    return { ok: true };
  });
}
