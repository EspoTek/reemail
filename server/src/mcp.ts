// The MCP server at /mcp: Streamable HTTP, stateless, authenticated by the same Bearer access tokens as the
// REST API. Every tool calls the same service functions as its REST route, so validation and behaviour match.
import type { FastifyInstance } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { Ctx } from './context.ts';
import type { AccountSettings as Settings } from './types.ts';
import { authOf, type Auth } from './auth/guard.ts';
import { addAccount, listAccounts, removeAccount, testAccount, updateAccount } from './api/accounts.ts';
import { addBucket, listBuckets, renameBucket } from './api/buckets.ts';
import { AccountPatch, AccountSettings, BucketName, NewBucket } from './api/schemas.ts';
import { status } from './api/status.ts';
import { discover } from './setup/discover.ts';
import { HttpError } from './http/errors.ts';

function result(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] };
}

function buildServer(ctx: Ctx, auth: Auth): McpServer {
  const server = new McpServer(
    { name: 'reemail', version: ctx.version },
    {
      instructions: `This is reemail, a self-hosted email client. With these tools you help the user add their mail accounts: discover_settings, then ask the user for the password, test_account, add_account, and sync_status until each account is "ok". Ask the user for each password and never repeat it back. Confirm before removing an account. The full guide is at ${ctx.config.publicUrl}/api/agent-guide.`,
    },
  );
  const userId = auth.userId;
  const readOnly = { readOnlyHint: true, openWorldHint: false };

  server.registerTool('whoami', {
    description: 'The reemail user these credentials belong to, and their scope ("setup" can manage accounts and buckets but cannot read or send mail).',
    annotations: readOnly,
  }, async () => {
    const user = ctx.db.prepare('SELECT id, email, name FROM users WHERE id = ?').get(userId);
    return result({ ...user, scope: auth.scope });
  });

  server.registerTool('discover_settings', {
    description: 'Suggest IMAP and SMTP settings for an email address from the domain\'s autoconfig file or Thunderbird\'s ISPDB. Fails when nothing is known; then ask the user for their provider\'s settings.',
    inputSchema: z.strictObject({ email: z.email().max(320) }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ email }) => result(await discover(ctx.discover, email)));

  server.registerTool('test_account', {
    description: 'Log in to IMAP and SMTP with these settings without saving anything, and report each result. Ask the user for the password first.',
    inputSchema: AccountSettings,
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (settings) => result(await testAccount(ctx, settings as Settings)));

  server.registerTool('add_account', {
    description: 'Add a mail account. Its settings are tested first and it is refused if IMAP or SMTP fails. reemail never flags or deletes mail on the server; it files the replies it sends in Sent and moves a thread to Archive when it is marked Done.',
    inputSchema: AccountSettings,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async (settings) => result(await addAccount(ctx, userId, settings as Settings)));

  server.registerTool('list_accounts', {
    description: 'List the mail accounts in reemail with their sync state. Passwords are never returned.',
    annotations: readOnly,
  }, async () => result(listAccounts(ctx, userId)));

  server.registerTool('update_account', {
    description: 'Change a mail account: pass its id and only what changes (name, email, or any IMAP or SMTP setting including passwords). Changed connection settings are tested first.',
    inputSchema: AccountPatch.extend({ id: z.string().min(1).max(128) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ id, ...patch }) => result(await updateAccount(ctx, userId, id, patch)));

  server.registerTool('remove_account', {
    description: 'Remove a mail account from reemail with its sorted threads and waits. Confirm with the user first. Mail on the server is not touched.',
    inputSchema: z.strictObject({ id: z.string().min(1).max(128) }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, async ({ id }) => {
    await removeAccount(ctx, userId, id);
    return result({ removed: id });
  });

  server.registerTool('sync_status', {
    description: 'Each account\'s sync state ("new", "syncing", "ok", or "error" with the error) and threads synced so far, plus how much mail is waiting to be sorted. Poll it after adding accounts.',
    annotations: readOnly,
  }, async () => result(status(ctx, userId)));

  server.registerTool('list_buckets', {
    description: 'List the buckets mail is sorted into: each mail account has its own, in display order.',
    annotations: readOnly,
  }, async () => result(listBuckets(ctx, userId, undefined)));

  server.registerTool('add_bucket', {
    description: 'Add a bucket to a mail account, after its existing ones. Only add buckets the user asks for.',
    inputSchema: NewBucket,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async ({ accountId, name }) => result(addBucket(ctx, userId, accountId, name)));

  server.registerTool('rename_bucket', {
    description: 'Rename a bucket.',
    inputSchema: BucketName.extend({ id: z.string().min(1).max(128) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ id, name }) => result(renameBucket(ctx, userId, id, name)));

  return server;
}

export function mcpRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.post('/mcp', { config: { auth: 'bearer' }, schema: { hide: true } }, async (request, reply) => {
    const server = buildServer(ctx, authOf(request));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(request.raw, reply.raw, request.body);
  });

  const notHere = { config: { auth: 'public' as const, noOriginCheck: true }, schema: { hide: true } };
  const stateless = async () => {
    throw new HttpError(405, 'This MCP server is stateless, so send each JSON-RPC request with POST.');
  };
  app.get('/mcp', notHere, stateless);
  app.delete('/mcp', notHere, stateless);
}
