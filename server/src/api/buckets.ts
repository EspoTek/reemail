// Buckets for agents (REST and MCP). Each mail account has its own buckets. Adding, renaming and deleting go through
// the triage actions, so they are undoable in the app and reach every client like any other change.
import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../context.ts';
import { newId } from '../crypto.ts';
import type { BucketView } from '../types.ts';
import { authOf } from '../auth/guard.ts';
import { notFound } from '../http/errors.ts';
import { applyActions } from '../state/actions.ts';
import { buckets } from '../state/views.ts';
import { IdParam, BucketName, BucketsQuery, BucketViewSchema, ErrorSchema, NewBucket, jsonSchema } from './schemas.ts';

/** Steps taken through this API have no screen in the app to go back to. */
const NO_PLACE = {};

/** Every bucket of this user's, or only those of one of their mail accounts (a 404 when it is not theirs). */
export function listBuckets(ctx: Ctx, userId: string, accountId: string | undefined): BucketView[] {
  if (accountId === undefined) return buckets(ctx.db, userId);
  if (ctx.db.prepare('SELECT 1 FROM mail_accounts WHERE id = ? AND user_id = ?').get(accountId, userId) === undefined) throw notFound('mail account', accountId);
  return buckets(ctx.db, userId).filter((b) => b.accountId === accountId);
}

function bucket(ctx: Ctx, userId: string, id: string): BucketView {
  const found = buckets(ctx.db, userId).find((b) => b.id === id);
  if (found === undefined) throw notFound('bucket', id);
  return found;
}

export function addBucket(ctx: Ctx, userId: string, accountId: string, name: string): BucketView {
  const id = newId();
  applyActions(ctx.db, ctx.hub, ctx.engine, userId, `New bucket ${name.trim()}`, NO_PLACE, [{ type: 'addBucket', id, accountId, name }]);
  return bucket(ctx, userId, id);
}

export function renameBucket(ctx: Ctx, userId: string, id: string, name: string): BucketView {
  const was = bucket(ctx, userId, id).name;
  applyActions(ctx.db, ctx.hub, ctx.engine, userId, `Renamed bucket ${was} to ${name.trim()}`, NO_PLACE, [{ type: 'renameBucket', bucketId: id, name }]);
  return bucket(ctx, userId, id);
}

export function deleteBucket(ctx: Ctx, userId: string, id: string): void {
  const { name } = bucket(ctx, userId, id);
  applyActions(ctx.db, ctx.hub, ctx.engine, userId, `Deleted bucket ${name}`, NO_PLACE, [{ type: 'deleteBucket', bucketId: id }]);
}

export function bucketRoutes(app: FastifyInstance, ctx: Ctx): void {
  const view = jsonSchema(BucketViewSchema, 'output');
  const error = jsonSchema(ErrorSchema, 'output');

  app.get('/api/buckets', {
    config: { auth: 'setup' },
    schema: {
      tags: ['buckets'],
      summary: 'List buckets',
      description: 'The buckets mail is sorted into. Each mail account has its own, and nobody starts with any. They come account by account, each account\'s in display order; pass accountId for one account\'s only.',
      querystring: jsonSchema(BucketsQuery),
      response: { 200: { type: 'array', items: view }, '4xx': error },
    },
  }, async (request) => listBuckets(ctx, authOf(request).userId, (request.query as { accountId?: string }).accountId));

  app.post('/api/buckets', {
    config: { auth: 'setup' },
    schema: {
      tags: ['buckets'],
      summary: 'Add a bucket',
      description: 'Adds a bucket to a mail account, after its existing ones. Ask the user before adding buckets they did not ask for.',
      body: jsonSchema(NewBucket),
      response: { 200: view, '4xx': error },
    },
  }, async (request) => {
    const body = request.body as { accountId: string; name: string };
    return addBucket(ctx, authOf(request).userId, body.accountId, body.name);
  });

  app.patch('/api/buckets/:id', {
    config: { auth: 'setup' },
    schema: {
      tags: ['buckets'],
      summary: 'Rename a bucket',
      params: jsonSchema(IdParam),
      body: jsonSchema(BucketName),
      response: { 200: view, '4xx': error },
    },
  }, async (request) => renameBucket(ctx, authOf(request).userId, (request.params as { id: string }).id, (request.body as { name: string }).name));

  app.delete('/api/buckets/:id', {
    config: { auth: 'setup' },
    schema: {
      tags: ['buckets'],
      summary: 'Delete a bucket',
      description: 'Confirm with the user first. Every email in the bucket goes back to new mail, to be sorted again. The user can undo it in the app.',
      params: jsonSchema(IdParam),
      response: { '4xx': error },
    },
  }, async (request) => {
    deleteBucket(ctx, authOf(request).userId, (request.params as { id: string }).id);
    return { ok: true };
  });
}
