// GET /api/status: sync state and counts, without any mail content (so a setup token may read it).
import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import type { Ctx } from '../context.ts';
import { authOf } from '../auth/guard.ts';
import { accounts } from '../state/views.ts';
import { StatusSchema, jsonSchema } from './schemas.ts';

export function status(ctx: Ctx, userId: string): z.infer<typeof StatusSchema> {
  const threadCounts = new Map(
    (ctx.db.prepare('SELECT account_id, COUNT(*) AS n FROM threads WHERE user_id = ? GROUP BY account_id').all(userId) as { account_id: string; n: number }[])
      .map((r) => [r.account_id, r.n]),
  );
  // New mail as the web app counts it (isNew in web/re.js): unsorted, or in a bucket with a reply not yet opened.
  const { newMail } = ctx.db.prepare("SELECT COUNT(*) AS newMail FROM threads WHERE user_id = ? AND (status = 'inbox' OR (status = 'bucket' AND unread = 1))")
    .get(userId) as { newMail: number };
  const buckets = ctx.db.prepare(`SELECT b.id, b.account_id AS accountId, b.name, COUNT(t.id) AS count FROM buckets b
      JOIN mail_accounts a ON a.id = b.account_id
      LEFT JOIN threads t ON t.bucket_id = b.id AND t.status = 'bucket'
    WHERE b.user_id = ? GROUP BY b.id ORDER BY a.position, a.created_at, a.id, b.position, b.created_at, b.id`).all(userId) as
    { id: string; accountId: string; name: string; count: number }[];
  return {
    version: ctx.version,
    accounts: accounts(ctx.db, userId).map((a) => ({ ...a, threads: threadCounts.get(a.id) ?? 0 })),
    counts: { newMail, buckets },
  };
}

export function statusRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.get('/api/status', {
    config: { auth: 'setup' },
    schema: {
      tags: ['setup'],
      summary: 'Sync state and counts',
      description: 'Each account\'s sync state ("new", "syncing", "ok" or "error" with syncError) and how many threads it has synced, the number of threads waiting to be sorted, how many are in each bucket, and the server version. Poll it after adding accounts to see the first sync finish.',
      response: { 200: jsonSchema(StatusSchema, 'output') },
    },
  }, async (request) => status(ctx, authOf(request).userId));
}
