// Who is asking, and may they? Runs before every /api and /mcp route.
//
// Each route declares config.auth:
//   public    anyone
//   optional  signed in or not (the handler decides)
//   session   a browser or desktop sign-in (cookie) only
//   setup     a sign-in, or a Bearer token of scope 'setup' or 'full'
//   full      a sign-in, or a Bearer token of scope 'full'
//   bearer    a Bearer token of any scope (the MCP server)
// A request that changes something and carries no Bearer token must send Origin equal to publicUrl (CSRF),
// unless the route is Bearer-only or sets config.noOriginCheck (the token exchange, which agents call without a browser).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Ctx } from '../context.ts';
import { HttpError } from '../http/errors.ts';
import { SESSION_COOKIE, sessionUser } from './sessions.ts';
import { verifyAccessToken, type Scope } from './tokens.ts';

export type AuthMode = 'public' | 'optional' | 'session' | 'setup' | 'full' | 'bearer';

export interface Auth {
  userId: string;
  scope: Scope;
  via: 'session' | 'bearer';
}

declare module 'fastify' {
  interface FastifyContextConfig {
    auth?: AuthMode;
    noOriginCheck?: boolean;
  }
  interface FastifyRequest {
    auth: Auth | null;
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function bearerToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (header === undefined) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (match === null) throw new HttpError(401, 'The Authorization header must be "Bearer <access token>".');
  return match[1];
}

function resolve(ctx: Ctx, request: FastifyRequest, reply: FastifyReply): Auth | null {
  const bearer = bearerToken(request);
  if (bearer !== undefined) return { ...verifyAccessToken(ctx.db, bearer), via: 'bearer' };
  const cookie = request.cookies[SESSION_COOKIE];
  if (cookie === undefined) return null;
  const userId = sessionUser(ctx.db, ctx.config, reply, cookie);
  return userId === undefined ? null : { userId, scope: 'full', via: 'session' };
}

/** The signed-in user, for handlers on routes whose mode guarantees one. */
export function authOf(request: FastifyRequest): Auth {
  if (request.auth === null) throw new Error(`reemail: ${request.routeOptions.url} reached its handler without a signed-in user`);
  return request.auth;
}

export function installGuard(app: FastifyInstance, ctx: Ctx): void {
  app.decorateRequest('auth', null);
  app.addHook('onRequest', async (request, reply) => {
    const mode = request.routeOptions.config.auth;
    if (mode === undefined) {
      if (request.is404) return;
      throw new Error(`reemail: route ${request.routeOptions.url} does not declare config.auth`);
    }
    // Bearer-only routes never read the cookie, so a cross-site request cannot borrow a sign-in there.
    if (!SAFE_METHODS.has(request.method) && request.headers.authorization === undefined && mode !== 'bearer' && !request.routeOptions.config.noOriginCheck) {
      if (request.headers.origin !== ctx.config.publicUrl) {
        throw new HttpError(403, `Requests that change something must come from ${ctx.config.publicUrl} (the Origin header did not match).`);
      }
    }
    if (mode === 'public') return;
    const auth = resolve(ctx, request, reply);
    request.auth = auth;
    if (mode === 'optional') return;
    if (auth === null) {
      throw new HttpError(401, mode === 'bearer' ? 'Send "Authorization: Bearer <access token>".' : 'Sign in first.');
    }
    const allowed =
      mode === 'setup' ? true
      : mode === 'full' ? auth.scope === 'full'
      : mode === 'session' ? auth.via === 'session'
      : auth.via === 'bearer';
    if (!allowed) {
      throw new HttpError(403, mode === 'full'
        ? 'A setup token cannot read mail, sort it or send it; it is only for adding accounts and buckets.'
        : mode === 'session' ? 'Only a signed-in browser or desktop app can do this.' : 'This endpoint takes a Bearer token.');
    }
  });
}
