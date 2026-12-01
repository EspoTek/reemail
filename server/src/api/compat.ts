// GET /api/compat: the level of the contract between this server and the desktop apps. The number is
// desktop/src/compat.json, which the desktop apps are built with too, so a server and an app agree exactly when
// they were built from the same level. An app that finds a different level refuses to open the server and says
// which side to update (desktop/src/compat.js). Bump it on any change that breaks a desktop app built before it,
// or that needs a server built after it, and log the bump in CLAUDE.md.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../context.ts';
import compat from '../../../desktop/src/compat.json' with { type: 'json' };
import { jsonSchema } from './schemas.ts';

const CompatSchema = z.object({
  compat: z.number().int().describe('The contract level. A desktop app opens this server only when it was built for the same level.'),
});

export function compatRoutes(app: FastifyInstance, _ctx: Ctx): void {
  app.get('/api/compat', {
    config: { auth: 'public' },
    schema: {
      tags: ['setup'],
      summary: 'The desktop contract level',
      description: 'The level of the contract between this server and the reemail desktop apps, raised on every breaking change. A desktop app opens the server only when it was built for the same level, and otherwise says whether the app or the server needs updating.',
      response: { 200: jsonSchema(CompatSchema, 'output') },
    },
  }, async () => ({ compat: compat.compat }));
}
