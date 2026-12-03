// The HTTP app: plugins, error handling, the guarded API and MCP routes, and the web app as static files.
import Fastify, { type FastifyError, type FastifyInstance, type FastifyServerOptions } from 'fastify';
import cookie from '@fastify/cookie';
import swagger from '@fastify/swagger';
import fastifyStatic from '@fastify/static';
import type { Ctx } from '../context.ts';
import { installGuard } from '../auth/guard.ts';
import { authRoutes } from '../auth/routes.ts';
import { SESSION_COOKIE } from '../auth/sessions.ts';
import { accountRoutes } from '../api/accounts.ts';
import { folderRoutes } from '../api/folders.ts';
import { bucketRoutes } from '../api/buckets.ts';
import { contactRoutes } from '../api/contacts.ts';
import { messageRoutes } from '../api/messages.ts';
import { searchRoutes } from '../api/search.ts';
import { stateRoutes } from '../api/state.ts';
import { sendRoutes } from '../api/send.ts';
import { statusRoutes } from '../api/status.ts';
import { compatRoutes } from '../api/compat.ts';
import { discoverRoutes } from '../setup/discover.ts';
import { HttpError } from './errors.ts';

export async function buildApp(ctx: Ctx, logger: FastifyServerOptions['logger']): Promise<FastifyInstance> {
  const app = Fastify({
    logger,
    // Behind `tailscale serve` or another proxy on the same machine, the client address comes from X-Forwarded-For.
    trustProxy: ['127.0.0.1', '::1'],
    // Reject unknown fields instead of silently dropping them, and never coerce types.
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });

  await app.register(cookie);
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'reemail',
        version: ctx.version,
        description: `The API of a reemail server.`,
      },
      servers: [{ url: ctx.config.publicUrl }],
      components: {
        securitySchemes: {
          bearer: { type: 'http', scheme: 'bearer', description: 'An access token (for agent setup, which is switched off for now).' },
          session: { type: 'apiKey', in: 'cookie', name: SESSION_COOKIE, description: 'The web and desktop apps\' sign-in.' },
        },
      },
      security: [{ bearer: [] }, { session: [] }],
    },
  });

  app.setErrorHandler((err: FastifyError, request, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message, ...err.extra });
    if (err.validation !== undefined) return reply.code(400).send({ error: `The request is not valid: ${err.message}.` });
    // Errors that carry their own status (Fastify's, and the mail engine's, e.g. 502 when SMTP refuses a reply) keep it.
    const status = err.statusCode !== undefined && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) request.log.error({ err }, 'request failed');
    return reply.code(status).send({ error: status === 500 ? `The server hit an error: ${err.message}` : err.message });
  });
  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({ error: `There is nothing at ${request.method} ${request.url.split('?')[0]}.` });
  });
  app.addHook('preClose', async () => ctx.hub.closeAll());

  await app.register(async (api) => {
    installGuard(api, ctx);
    authRoutes(api, ctx);
    stateRoutes(api, ctx);
    sendRoutes(api, ctx);
    messageRoutes(api, ctx);
    accountRoutes(api, ctx);
    folderRoutes(api, ctx);
    bucketRoutes(api, ctx);
    searchRoutes(api, ctx);
    contactRoutes(api, ctx);
    discoverRoutes(api, ctx);
    statusRoutes(api, ctx);
    compatRoutes(api, ctx);
    // Agent setup (agentTokenRoutes, guideRoutes, mcpRoutes) is switched off for now at the owner's request
    // (2026-12-01). Register those three here to bring it back.
    api.get('/api/openapi.json', { config: { auth: 'public' }, schema: { hide: true } }, async () => app.swagger());
  });

  // no-cache: a browser or the desktop app asks again (by ETag) every time, so a deploy reaches it at once. The old
  // max-age=0 let Cloudflare's browser cache setting stretch it to four hours.
  await app.register(fastifyStatic, {
    root: ctx.paths.webDir, index: 'index.html', wildcard: true, cacheControl: false,
    setHeaders: (reply) => { reply.header('cache-control', 'no-cache'); },
  });
  return app;
}
