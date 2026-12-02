// GET /api/search: find threads in any status, for the app's search screen.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../context.ts';
import { authOf } from '../auth/guard.ts';
import { searchThreads } from '../state/search.ts';
import { ErrorSchema, jsonSchema } from './schemas.ts';

const SearchQuery = z.strictObject({
  q: z.string().max(500).describe('The words to find, separated by spaces: at least 2 characters.'),
  accountId: z.string().min(1).max(128).optional().describe('Only this mail account\'s threads.'),
});

export function searchRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.get('/api/search', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'Search threads',
      description: 'Threads in any status (new, in a bucket, done, binned or in spam) where every word appears, ignoring case, in the subject or in the sender\'s name or address or the text of one of the emails. Newest first, at most 50, each with all its messages, as { threads }. 400 when q is shorter than 2 characters.',
      querystring: jsonSchema(SearchQuery),
      response: { '4xx': jsonSchema(ErrorSchema, 'output') },
    },
  }, async (request) => {
    const query = request.query as z.infer<typeof SearchQuery>;
    return { threads: searchThreads(ctx.db, authOf(request).userId, query.q, query.accountId) };
  });
}
