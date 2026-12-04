// /api/auth: owner claim, sign-in, changing the password, name and sign-in email, two-step sign-in, agent setup tokens
// and the token exchange.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../context.ts';
import type { DB } from '../db.ts';
import { tx } from '../db.ts';
import { hashPassword, hashToken, newId, verifyPassword } from '../crypto.ts';
import { HttpError } from '../http/errors.ts';
import { ErrorSchema, TokenResponse, UserSchema, jsonSchema } from '../api/schemas.ts';
import type { User } from '../types.ts';
import { authOf } from './guard.ts';
import { createLoginLimiter } from './limiter.ts';
import { setupPrompt } from './prompt.ts';
import { SESSION_COOKIE, endSession, startSession } from './sessions.ts';
import { consumeClaimToken, createSetupToken, exchangeToken } from './tokens.ts';
import {
  REFUSED, disableTwoStep, enableTwoStep, isAppCode, isTotpSecret, matchingStep, newTotpSecret, normaliseCode, otpauthUri,
  recoveryCodesLeft, twoStepOn, useCode,
} from './twostep.ts';

/** The name the authenticator app files the code under. */
const ISSUER = 'reemail';
const Code = z.string().min(1).max(40).describe('A 6-digit code from the authenticator app, or one of the recovery codes (each works once).');

const OwnerBody = z.strictObject({
  claim: z.string().min(1).max(200).describe('The token from the setup link the server printed at first start.'),
  name: z.string().min(1).max(200),
  email: z.email().max(320),
  password: z.string().min(8).max(1024),
});
const LoginBody = z.strictObject({
  email: z.string().min(1).max(320),
  password: z.string().min(1).max(1024),
  code: Code.optional().describe('Only for a login with two-step sign-in on: send the email and password again with the code, after the first answer asked for one.'),
});
const LoginResponse = z.union([
  UserSchema,
  z.object({ needsCode: z.literal(true).describe('The password is right and the login has two-step sign-in on: send the request again with code.') }),
]);
const TwoStepSecretResponse = z.object({
  secret: z.string().describe('The authenticator app\'s secret, base32, for typing in by hand.'),
  uri: z.string().describe('The otpauth:// address to show as a QR code.'),
});
const TwoStepOnBody = z.strictObject({
  currentPassword: z.string().min(1).max(1024),
  secret: z.string().min(1).max(64).describe('The secret from POST /api/auth/two-step/secret, as it came.'),
  code: z.string().min(1).max(40).describe('A 6-digit code the app shows for that secret now.'),
});
const TwoStepOnResponse = z.object({ recoveryCodes: z.array(z.string()).describe('One-time recovery codes. This is the only time they are given out.') });
const TwoStepOffBody = z.strictObject({ currentPassword: z.string().min(1).max(1024), code: Code });
const TokenBody = z.object({
  grant_type: z.literal('refresh_token'),
  refresh_token: z.string().min(1).max(200).describe('The one-time setup token the user gave you, or the refresh token from your last exchange.'),
});
const MeResponse = z.union([UserSchema.extend({ scope: z.enum(['setup', 'full']) }), z.object({ needsOwner: z.literal(true) })]);
const CurrentPassword = z.string().min(1).max(1024).describe('The password the user signs in with now: every change to the login asks for it.');
const PasswordBody = z.strictObject({
  currentPassword: CurrentPassword,
  newPassword: z.string().min(8).max(1024),
});
const PasswordResponse = z.object({ signedOut: z.number().int().describe('How many other sign-ins (browsers, desktop apps, agent tokens) were ended.') });
const ProfileBody = z.strictObject({
  currentPassword: CurrentPassword,
  name: z.string().min(1).max(200),
  email: z.email().max(320).describe('The email address the user signs in with.'),
});

interface UserRow { id: string; email: string; name: string; password_hash: string }

/** The login as the API shows it. */
export function userView(db: DB, userId: string): User {
  const row = db.prepare('SELECT id, email, name FROM users WHERE id = ?').get(userId) as Omit<User, 'twoStep'> | undefined;
  if (row === undefined) throw new Error(`reemail: no user ${userId}`);
  return {
    id: row.id, email: row.email, name: row.name,
    twoStep: twoStepOn(db, userId) ? { recoveryCodesLeft: recoveryCodesLeft(db, userId) } : null,
  };
}

function userCount(ctx: Ctx): number {
  return (ctx.db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
}

export function authRoutes(app: FastifyInstance, ctx: Ctx): void {
  const limiter = createLoginLimiter();
  // Wrong current passwords on the settings forms, per user: a borrowed sign-in cannot guess its way to the password.
  const confirmLimiter = createLoginLimiter();

  /**
   * The signed-in user's row, once their current password checks out, and then `code` when one is given (a check of a
   * code that returns null when it is right and the sentence for the refusal otherwise). 403 for a wrong password (not 401: to the apps a 401 means the sign-in itself has
   * ended), 422 for a wrong code, 429 after too many of either. The lockout is reset only when everything passed, so a
   * right password cannot clear the wrong codes typed with it.
   */
  function confirmLogin(userId: string, password: string, code?: () => string | null): UserRow {
    const keys = [`user:${userId}`];
    const wait = confirmLimiter.wait(keys);
    if (wait > 0) throw new HttpError(429, `Too many wrong tries, so wait ${Math.ceil(wait / 1000)} seconds before trying again.`);
    const user = ctx.db.prepare('SELECT id, email, name, password_hash FROM users WHERE id = ?').get(userId) as UserRow | undefined;
    if (user === undefined) throw new Error(`reemail: signed-in user ${userId} has no users row`);
    if (!verifyPassword(password, user.password_hash)) {
      confirmLimiter.fail(keys);
      throw new HttpError(403, 'That is not your current password.');
    }
    const refused = code === undefined ? null : code();
    if (refused !== null) {
      confirmLimiter.fail(keys);
      throw new HttpError(422, refused);
    }
    confirmLimiter.succeed(keys);
    return user;
  }

  app.post('/api/auth/owner', {
    config: { auth: 'public' },
    schema: {
      tags: ['auth'],
      summary: 'Create the owner account (first start only)',
      description: 'Works only while the server has no users, with the claim token from the link the server logged at first start. Signs the owner in (session cookie). Nobody starts with any buckets: each mail account gets its own as the owner makes them.',
      body: jsonSchema(OwnerBody),
      response: { 200: jsonSchema(UserSchema, 'output'), '4xx': jsonSchema(ErrorSchema, 'output') },
    },
  }, async (request, reply) => {
    const body = request.body as z.infer<typeof OwnerBody>;
    const name = body.name.trim();
    if (name === '') throw new HttpError(400, 'Your name cannot be blank.');
    const user = tx(ctx.db, () => {
      if (userCount(ctx) > 0) throw new HttpError(409, 'This server already has an owner; sign in instead.');
      consumeClaimToken(ctx.db, body.claim);
      const now = Date.now();
      const user = { id: newId(), email: body.email.trim(), name };
      ctx.db.prepare('INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(user.id, user.email, user.name, hashPassword(body.password), now);
      return user;
    });
    startSession(ctx.db, ctx.config, reply, user.id, request.headers['user-agent'] ?? '');
    return userView(ctx.db, user.id);
  });

  app.post('/api/auth/login', {
    config: { auth: 'public' },
    schema: {
      tags: ['auth'],
      summary: 'Sign in (web and desktop apps)',
      description: 'Sets an httpOnly session cookie that lasts 90 days and renews as it is used. Agents use a setup token instead. When the login has two-step sign-in on, the right email and password answer { needsCode: true } and sign nothing in: send them again with code.',
      body: jsonSchema(LoginBody),
      response: { 200: jsonSchema(LoginResponse, 'output'), '4xx': jsonSchema(ErrorSchema, 'output') },
    },
  }, async (request, reply) => {
    const body = request.body as z.infer<typeof LoginBody>;
    const keys = [`ip:${request.ip}`, `email:${body.email.trim().toLowerCase()}`];
    const wait = limiter.wait(keys);
    if (wait > 0) throw new HttpError(429, `Too many failed sign-ins, so wait ${Math.ceil(wait / 1000)} seconds before trying again.`);
    const user = ctx.db.prepare('SELECT id, email, name, password_hash FROM users WHERE email = ?').get(body.email.trim()) as UserRow | undefined;
    if (user === undefined || !verifyPassword(body.password, user.password_hash)) {
      limiter.fail(keys);
      throw new HttpError(401, 'That email address and password do not match.');
    }
    if (twoStepOn(ctx.db, user.id)) {
      // A right password alone does not clear the lockout, so it cannot be used to guess codes without limit.
      if (body.code === undefined) return { needsCode: true as const };
      const refused = tx(ctx.db, () => useCode(ctx.db, ctx.config.secretKey, user.id, body.code!, Date.now()));
      if (refused !== null) {
        limiter.fail(keys);
        throw new HttpError(401, refused);
      }
    }
    limiter.succeed(keys);
    startSession(ctx.db, ctx.config, reply, user.id, request.headers['user-agent'] ?? '');
    return userView(ctx.db, user.id);
  });

  app.post('/api/auth/logout', {
    config: { auth: 'session' },
    schema: { tags: ['auth'], summary: 'Sign out this browser or desktop app' },
  }, async (request, reply) => {
    endSession(ctx.db, reply, request.cookies[SESSION_COOKIE]!);
    return { ok: true };
  });

  app.get('/api/auth/me', {
    config: { auth: 'optional' },
    schema: {
      tags: ['auth'],
      summary: 'Who am I?',
      description: 'The signed-in user and the scope of the credentials used. Returns { needsOwner: true } while the server has no owner yet, and 401 when not signed in.',
      response: { 200: jsonSchema(MeResponse, 'output'), '4xx': jsonSchema(ErrorSchema, 'output') },
    },
  }, async (request) => {
    if (userCount(ctx) === 0) return { needsOwner: true };
    if (request.auth === null) throw new HttpError(401, 'Sign in first.');
    return { ...userView(ctx.db, request.auth.userId), scope: request.auth.scope };
  });

  app.post('/api/auth/password', {
    config: { auth: 'session' },
    schema: {
      tags: ['auth'],
      summary: 'Change the password (web and desktop apps)',
      description: 'Needs the current password. Ends every other sign-in of this user, browsers, desktop apps and agent tokens alike, and keeps this one.',
      body: jsonSchema(PasswordBody),
      response: { 200: jsonSchema(PasswordResponse, 'output'), '4xx': jsonSchema(ErrorSchema, 'output') },
    },
  }, async (request) => {
    const body = request.body as z.infer<typeof PasswordBody>;
    const userId = authOf(request).userId;
    confirmLogin(userId, body.currentPassword);
    const keep = hashToken(request.cookies[SESSION_COOKIE]!);
    const signedOut = tx(ctx.db, () => {
      ctx.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(body.newPassword), userId);
      const sessions = ctx.db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(userId, keep).changes;
      const tokens = ctx.db.prepare('DELETE FROM tokens WHERE user_id = ?').run(userId).changes;
      return Number(sessions) + Number(tokens);
    });
    return { signedOut };
  });

  app.patch('/api/auth/me', {
    config: { auth: 'session' },
    schema: {
      tags: ['auth'],
      summary: 'Change the name and the sign-in email (web and desktop apps)',
      description: 'Needs the current password. 409 when another login already uses that email address.',
      body: jsonSchema(ProfileBody),
      response: { 200: jsonSchema(UserSchema, 'output'), '4xx': jsonSchema(ErrorSchema, 'output') },
    },
  }, async (request) => {
    const body = request.body as z.infer<typeof ProfileBody>;
    const userId = authOf(request).userId;
    const name = body.name.trim();
    if (name === '') throw new HttpError(400, 'Your name cannot be blank.');
    const email = body.email.trim();
    confirmLogin(userId, body.currentPassword);
    return tx(ctx.db, () => {
      const taken = ctx.db.prepare('SELECT 1 FROM users WHERE email = ? AND id != ?').get(email, userId);
      if (taken !== undefined) throw new HttpError(409, 'Another login already uses that email address.');
      ctx.db.prepare('UPDATE users SET name = ?, email = ? WHERE id = ?').run(name, email, userId);
      return userView(ctx.db, userId);
    });
  });

  app.post('/api/auth/two-step/secret', {
    config: { auth: 'session' },
    schema: {
      tags: ['auth'],
      summary: 'Make a secret for turning two-step sign-in on (web and desktop apps)',
      description: 'Nothing is stored: the app shows the secret (as a QR code of uri, and as text) and sends it back with a code to POST /api/auth/two-step. 409 when two-step sign-in is already on.',
      response: { 200: jsonSchema(TwoStepSecretResponse, 'output'), '4xx': jsonSchema(ErrorSchema, 'output') },
    },
  }, async (request) => {
    const user = userView(ctx.db, authOf(request).userId);
    if (user.twoStep !== null) throw new HttpError(409, 'Two-step sign-in is already on.');
    const secret = newTotpSecret();
    return { secret, uri: otpauthUri(secret, user.email, ISSUER) };
  });

  app.post('/api/auth/two-step', {
    config: { auth: 'session' },
    schema: {
      tags: ['auth'],
      summary: 'Turn two-step sign-in on (web and desktop apps)',
      description: 'Needs the current password, the secret from POST /api/auth/two-step/secret and a code the authenticator app shows for it now (403 wrong password, 422 wrong code). Answers with the recovery codes, which are never shown again. Other sign-ins stay signed in.',
      body: jsonSchema(TwoStepOnBody),
      response: { 200: jsonSchema(TwoStepOnResponse, 'output'), '4xx': jsonSchema(ErrorSchema, 'output') },
    },
  }, async (request) => {
    const body = request.body as z.infer<typeof TwoStepOnBody>;
    const userId = authOf(request).userId;
    if (!isTotpSecret(body.secret)) throw new HttpError(400, 'That secret did not come from this server; start again.');
    let step: number | null = null;
    confirmLogin(userId, body.currentPassword, () => {
      const code = normaliseCode(body.code);
      step = isAppCode(code) ? matchingStep(body.secret, code, Date.now()) : null;
      return step === null ? REFUSED.app : null;
    });
    return tx(ctx.db, () => {
      if (twoStepOn(ctx.db, userId)) throw new HttpError(409, 'Two-step sign-in is already on.');
      return { recoveryCodes: enableTwoStep(ctx.db, ctx.config.secretKey, userId, body.secret, step!) };
    });
  });

  app.delete('/api/auth/two-step', {
    config: { auth: 'session' },
    schema: {
      tags: ['auth'],
      summary: 'Turn two-step sign-in off (web and desktop apps)',
      description: 'Needs the current password and a code from the authenticator app or a recovery code (403 wrong password, 422 wrong code). The recovery codes stop working.',
      body: jsonSchema(TwoStepOffBody),
      response: { 200: jsonSchema(UserSchema, 'output'), '4xx': jsonSchema(ErrorSchema, 'output') },
    },
  }, async (request) => {
    const body = request.body as z.infer<typeof TwoStepOffBody>;
    const userId = authOf(request).userId;
    if (!twoStepOn(ctx.db, userId)) throw new HttpError(409, 'Two-step sign-in is already off.');
    confirmLogin(userId, body.currentPassword, () => tx(ctx.db, () => useCode(ctx.db, ctx.config.secretKey, userId, body.code, Date.now())));
    disableTwoStep(ctx.db, userId);
    return userView(ctx.db, userId);
  });
}

/**
 * Setting reemail up through an AI agent: one-time setup tokens and their exchange. Switched off
 * (owner, 2026-12-01: agents refuse to handle a pasted token or mail passwords); not registered in
 * http/app.ts. The agent guide (api/guide.ts) and MCP (mcp.ts) belong to the same flow.
 */
export function agentTokenRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.post('/api/auth/setup-tokens', {
    config: { auth: 'session' },
    schema: {
      tags: ['auth'],
      summary: 'Create a one-time setup token for an AI agent',
      description: 'For the signed-in user only. Returns the token (valid 30 minutes, usable once) and the prompt the user copies to their agent. The token\'s scope is "setup": accounts, buckets and status, never mail content or sending.',
    },
  }, async (request) => {
    const { token, expiresAt } = createSetupToken(ctx.db, authOf(request).userId);
    return { token, expiresAt, prompt: setupPrompt(ctx.config.publicUrl, token, expiresAt) };
  });

  app.post('/api/auth/token', {
    config: { auth: 'public', noOriginCheck: true },
    schema: {
      tags: ['auth'],
      summary: 'Exchange a setup or refresh token for an access token',
      description: 'Send the one-time setup token the user gave you (or your latest refresh token) as refresh_token. Each token works once. You get an access token valid for 1 hour (send it as "Authorization: Bearer <access_token>") and a new refresh token valid for 30 minutes. Never show tokens to the user or anyone else. Presenting a token twice revokes every token issued from the same setup token.',
      body: jsonSchema(TokenBody),
      response: { 200: jsonSchema(TokenResponse, 'output'), '4xx': jsonSchema(ErrorSchema, 'output') },
    },
  }, async (request) => {
    const body = request.body as z.infer<typeof TokenBody>;
    return exchangeToken(ctx.db, body.refresh_token);
  });
}
