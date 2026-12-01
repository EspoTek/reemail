// GET /api/agent-guide (Markdown for an AI agent) and GET /tools/import-mailspring.mjs.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../context.ts';
import { HttpError } from '../http/errors.ts';

const IMPORTER = 'import-mailspring.mjs';

export function agentGuide(url: string): string {
  return `# Setting up reemail: a guide for AI agents

reemail is a self-hosted email client built for people with ADHD. It reads the user's mailboxes over IMAP,
lets them sort each email into a few large buckets (with an optional action date) instead of facing a long
inbox, and sends their replies over SMTP. Sorting lives in reemail, and it never flags or deletes anything on
the mail server. It writes there in two ways only: a copy of each reply it sends goes in the Sent folder, and
marking a thread Done moves its inbox mail to the Archive folder (undo moves it back).

You have been asked to help the user add their mail accounts to the reemail server at ${url}.
The full API description is at ${url}/api/openapi.json.

## Rules

- Ask the user for each password when you need it, and never repeat a password back to them or anyone else.
- Never print, quote or summarise tokens. Keep them to yourself and send them only to ${url}.
- Confirm with the user before removing an account.
- Your token's scope is "setup". It can add and change accounts and buckets and read sync status. It cannot
  read mail, sort it or send it, so do not try.
- If something fails, tell the user what the server said rather than guessing.

## 1. Exchange the setup token

The user gave you a one-time setup token. Exchange it straight away; it expires 30 minutes after it was made.

\`\`\`
POST ${url}/api/auth/token
Content-Type: application/json

{"grant_type": "refresh_token", "refresh_token": "<the setup token>"}
\`\`\`

The answer holds \`access_token\` (valid for 1 hour) and \`refresh_token\` (valid for 30 minutes). Send the
access token on every other request as \`Authorization: Bearer <access_token>\`. Each refresh token works once:
when the access token runs out, exchange the latest refresh token the same way to get a new pair. Presenting a
token a second time revokes every token issued from that setup token, and the user would have to make a new one.

## 2. Add each mail account

For each address the user wants in reemail:

1. **Discover** suggested settings: \`GET ${url}/api/setup/discover?email=<address>\`. It returns IMAP and
   SMTP host, port, \`tls\` ("tls" for implicit TLS, "starttls" to upgrade a plain connection) and username,
   or a 404 when nothing is known, in which case ask the user for their provider's settings. Show the user
   what you found.
2. **Ask for the password.** Gmail, iCloud, Yahoo and Outlook accounts with two-factor sign-in need an app
   password made in the provider's security settings, not the normal password.
3. **Test** without saving: \`POST ${url}/api/accounts/test\` with the account settings (below). It answers
   \`{"imap": {"ok": true}, "smtp": {"ok": false, "error": "..."}}\`. Fix what failed with the user and test again.
4. **Add** it: \`POST ${url}/api/accounts\` with the same body. The server tests again and refuses with 422 if
   either connection fails; on success it starts syncing and returns the account.

The account settings body:

\`\`\`json
{
  "email": "sam@example.com",
  "name": "Sam Lee",
  "imap": { "host": "imap.example.com", "port": 993, "tls": "tls", "username": "sam@example.com", "password": "..." },
  "smtp": { "host": "smtp.example.com", "port": 465, "tls": "tls", "username": "sam@example.com", "password": "..." }
}
\`\`\`

\`name\` is the sender name people see on replies. To change an account later use
\`PATCH ${url}/api/accounts/<id>\` with only the fields that change; \`DELETE ${url}/api/accounts/<id>\` removes it
from reemail (after the user confirms) without touching the mail on the server. \`GET ${url}/api/accounts\` lists them.

## 3. Check the sync

\`GET ${url}/api/status\` shows each account's \`syncState\` ("new", "syncing", "ok" or "error" with
\`syncError\`) and how many threads it has synced so far. The first sync of a large mailbox can take a few
minutes. When every account is "ok", tell the user they can open ${url} and start sorting.

## Buckets

Each mail account has its own buckets, and nobody starts with any. \`GET ${url}/api/buckets\` lists them (add
\`?accountId=<id>\` for one account's), \`POST ${url}/api/buckets\` with \`{"accountId": "...", "name": "..."}\` adds one,
\`PATCH ${url}/api/buckets/<id>\` with \`{"name": "..."}\` renames one and \`DELETE ${url}/api/buckets/<id>\` deletes
one (its mail goes back to new mail, to be sorted again). Only change buckets the user asks you to.

## Using MCP instead

reemail is also an MCP server at \`${url}/mcp\` (Streamable HTTP, stateless). Connect with the header
\`Authorization: Bearer <access_token>\` after step 1. Its tools mirror the API above: \`whoami\`,
\`discover_settings\`, \`test_account\`, \`add_account\`, \`list_accounts\`, \`update_account\`, \`remove_account\`,
\`sync_status\`, \`list_buckets\`, \`add_bucket\` and \`rename_bucket\`.

## Importing from Mailspring (macOS)

If the user already uses Mailspring on a Mac, their accounts and passwords can be imported instead of typed in.
Have the user download ${url}/tools/${IMPORTER} and run it with Node.js on that Mac; the comment at the top of
the script explains how. The user runs it themselves, so the passwords never pass through you.
`;
}

export function guideRoutes(app: FastifyInstance, ctx: Ctx): void {
  const guide = agentGuide(ctx.config.publicUrl);

  app.get('/api/agent-guide', {
    config: { auth: 'public' },
    schema: {
      tags: ['setup'],
      summary: 'Setup guide for AI agents (Markdown)',
      description: 'Read this first when helping a user set up reemail: the token exchange, the setup steps and the rules to follow.',
      produces: ['text/markdown'],
    },
  }, async (_request, reply) => reply.type('text/markdown; charset=utf-8').send(guide));

  app.get(`/tools/${IMPORTER}`, {
    config: { auth: 'public' },
    schema: { hide: true },
  }, async (_request, reply) => {
    const path = join(ctx.paths.toolsDir, IMPORTER);
    const found = await stat(path).then((s) => s.isFile(), (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false;
      throw err;
    });
    if (!found) throw new HttpError(404, `${IMPORTER} is not on this server yet.`);
    return reply.type('text/javascript; charset=utf-8').send(createReadStream(path));
  });
}
