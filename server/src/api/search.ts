// GET /api/search: find threads in any status, for the app's search screen. GET /api/search/server: older mail on the
// mail servers that reemail does not hold, opened with GET /api/found/:ref, and kept (to reply or forward) with POST
// /api/found/:ref/keep.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../context.ts';
import { authOf } from '../auth/guard.ts';
import { searchThreads } from '../state/search.ts';
import { thread } from '../state/views.ts';
import { ErrorSchema, jsonSchema } from './schemas.ts';

const SearchQuery = z.strictObject({
  q: z.string().max(500).describe('The words to find, separated by spaces: at least 2 characters.'),
  accountId: z.string().min(1).max(128).optional().describe('Only this mail account\'s threads.'),
});

/** A found email's ref (FoundView): where it is on the mail server. */
export const RefParam = z.strictObject({ ref: z.string().min(1).max(4096) });

export function searchRoutes(app: FastifyInstance, ctx: Ctx): void {
  const error = jsonSchema(ErrorSchema, 'output');
  const fetched = 'Read from the mail server: 404 when the email is not there any more, 503 when its account is not connected right now.';

  app.get('/api/search', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'Search threads',
      description: 'Threads in any status (new, in a bucket, done, binned or in spam) where every word appears, ignoring case, in the subject, or in one of the emails\' subject, sender (name or address), To or Cc (a name or address), text or attached file names. Each word can match a different email or field. Newest first, at most 50, each with all its messages, as { threads }. 400 when q is shorter than 2 characters.',
      querystring: jsonSchema(SearchQuery),
      response: { '4xx': error },
    },
  }, async (request) => {
    const query = request.query as z.infer<typeof SearchQuery>;
    return { threads: searchThreads(ctx.db, authOf(request).userId, query.q, query.accountId) };
  });

  app.get('/api/search/server', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'Search older mail on the mail servers',
      description: 'Emails in each account\'s Sent, Archive or All Mail folder on its mail server that reemail does not hold, where every word appears, ignoring case, in the subject, sender, To, Cc or text (IMAP SEARCH, read-only). Newest first, at most 50, as { found, notConnected }: notConnected lists the addresses of accounts not searched because they are not connected right now. 400 when q is shorter than 2 characters.',
      querystring: jsonSchema(SearchQuery),
      response: { '4xx': error, '5xx': error },
    },
  }, async (request) => {
    const query = request.query as z.infer<typeof SearchQuery>;
    return ctx.engine.searchServer(authOf(request).userId, query.q, query.accountId);
  });

  app.get('/api/found/:ref', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'Open an email found on a mail server',
      description: `The email, read from the mail server and not stored, as { ref, accountId, subject, where, message }. message.id is the ref, for its attachments, the email as sent and its original. ${fetched}`,
      params: jsonSchema(RefParam),
      response: { '4xx': error, '5xx': error },
    },
  }, async (request) => ctx.engine.openFound(authOf(request).userId, (request.params as z.infer<typeof RefParam>).ref));

  app.post('/api/found/:ref/keep', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'Keep an email found on a mail server',
      description: `Stores the email so it can be replied to or forwarded: in the conversation it belongs to, or as a thread of its own filed as Done. Changes nothing on the mail server. Returns the thread. ${fetched}`,
      params: jsonSchema(RefParam),
      response: { '4xx': error, '5xx': error },
    },
  }, async (request) => {
    const { userId } = authOf(request);
    const threadId = await ctx.engine.keepFound(userId, (request.params as z.infer<typeof RefParam>).ref);
    return thread(ctx.db, userId, threadId);
  });
}
