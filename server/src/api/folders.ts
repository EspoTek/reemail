// An account's other folders and its spam: which folders besides INBOX are read (their mail is sorted like INBOX's),
// and Check spam, the mail in the account's Junk folder.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../context.ts';
import type { FolderView, ThreadView } from '../types.ts';
import { authOf } from '../auth/guard.ts';
import { HttpError, notFound } from '../http/errors.ts';
import { accountsEvent, spamThreads } from '../state/views.ts';
import { ErrorSchema, IdParam, jsonSchema } from './schemas.ts';

const FolderSwitch = z.strictObject({
  path: z.string().min(1).max(1000).describe('The folder, as GET /api/accounts/:id/folders names it.'),
  on: z.boolean().describe('true: read this folder and sort its mail like INBOX\'s. false: stop reading it (mail already in reemail stays).'),
});

interface AccountPaths { id: string; junk_path: string | null }

function ownAccount(ctx: Ctx, userId: string, id: string): AccountPaths {
  const row = ctx.db.prepare('SELECT id, junk_path FROM mail_accounts WHERE id = ? AND user_id = ?').get(id, userId) as AccountPaths | undefined;
  if (row === undefined) throw notFound('mail account', id);
  return row;
}

function switchedOn(ctx: Ctx, accountId: string): Set<string> {
  return new Set((ctx.db.prepare('SELECT path FROM account_folders WHERE account_id = ?').all(accountId) as { path: string }[]).map(r => r.path));
}

/** The folders that can be switched on for an account, from the mail server now, each saying whether it is on. 503 when the account is not connected. */
export async function listFolders(ctx: Ctx, userId: string, accountId: string): Promise<FolderView[]> {
  ownAccount(ctx, userId, accountId);
  const folders = await ctx.engine.listFolders(accountId);
  const on = switchedOn(ctx, accountId);
  return folders.map(f => ({ path: f.path, label: f.label, on: on.has(f.path) }));
}

/** Switch a folder on (its mail is read from now on, all of it the first time) or off. Returns the folders as listFolders does. */
export async function switchFolder(ctx: Ctx, userId: string, accountId: string, path: string, on: boolean): Promise<FolderView[]> {
  ownAccount(ctx, userId, accountId);
  if (on) {
    const there = (await ctx.engine.listFolders(accountId)).some(f => f.path === path);
    if (!there) throw new HttpError(400, `There is no folder ${path} on this account that can be switched on.`);
    ctx.db.prepare('INSERT INTO account_folders (account_id, path, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(accountId, path, Date.now());
  } else {
    ctx.db.prepare('DELETE FROM account_folders WHERE account_id = ? AND path = ?').run(accountId, path);
    // Switched on again later, it is read from the start; mail already in reemail is not stored twice.
    ctx.db.prepare("DELETE FROM folder_sync WHERE account_id = ? AND path = ? AND role = 'folder'").run(accountId, path);
  }
  ctx.engine.foldersChanged(accountId);
  ctx.hub.publish(userId, [accountsEvent(ctx.db, userId)]);
  return listFolders(ctx, userId, accountId);
}

/** Check spam: the account's spam, newest first. junkPath null: the server has no spam folder (or the account has not connected yet). */
export function spam(ctx: Ctx, userId: string, accountId: string): { junkPath: string | null; threads: ThreadView[] } {
  const account = ownAccount(ctx, userId, accountId);
  return { junkPath: account.junk_path, threads: spamThreads(ctx.db, userId, accountId) };
}

export function folderRoutes(app: FastifyInstance, ctx: Ctx): void {
  const error = jsonSchema(ErrorSchema, 'output');
  const params = jsonSchema(IdParam);

  app.get('/api/accounts/:id/folders', {
    config: { auth: 'full' },
    schema: {
      tags: ['accounts'],
      summary: 'List the folders that can be switched on',
      description: 'Every folder on the mail server besides INBOX, Sent, Junk, Drafts and All Mail, as { folders: [{ path, label, on }] }. A folder that is on is read like INBOX: its mail is sorted in reemail and stays in its folder on the server. 503 when the account is not connected right now.',
      params,
      response: { '4xx': error, '5xx': error },
    },
  }, async (request) => ({ folders: await listFolders(ctx, authOf(request).userId, (request.params as { id: string }).id) }));

  app.put('/api/accounts/:id/folders', {
    config: { auth: 'full' },
    schema: {
      tags: ['accounts'],
      summary: 'Switch a folder on or off',
      description: 'On: the folder is read from now on, all of its mail the first time, and sorted like INBOX\'s. Off: it is no longer read, and its mail already in reemail stays. Returns the folders as GET does. 503 when the account is not connected right now.',
      params,
      body: jsonSchema(FolderSwitch),
      response: { '4xx': error, '5xx': error },
    },
  }, async (request) => {
    const body = request.body as z.infer<typeof FolderSwitch>;
    return { folders: await switchFolder(ctx, authOf(request).userId, (request.params as { id: string }).id, body.path, body.on) };
  });

  app.get('/api/accounts/:id/spam', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'Check spam',
      description: 'The mail in the account\'s Junk folder, newest first, each thread with its messages, as { junkPath, threads }. junkPath is null when the mail server has no spam folder. Take an email out of spam with the notSpam action: it moves from Junk to INBOX on the server and joins new mail.',
      params,
      response: { '4xx': error },
    },
  }, async (request) => spam(ctx, authOf(request).userId, (request.params as { id: string }).id));
}
