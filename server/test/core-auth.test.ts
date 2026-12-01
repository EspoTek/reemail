import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClaimToken } from '../src/auth/tokens.ts';
import { PUBLIC_URL, call, makeApp, owner, seedAccount, sessionCookie } from './core-helpers.ts';

test('owner claim: needsOwner, bad claim refused, owner created with no buckets, only once', async () => {
  const t = await makeApp();
  assert.deepEqual((await t.app.inject({ method: 'GET', url: '/api/auth/me' })).json(), { needsOwner: true });

  const bad = await t.app.inject({
    method: 'POST', url: '/api/auth/owner', headers: { origin: PUBLIC_URL },
    payload: { claim: 'rc_nope', name: 'Mallory', email: 'm@example.test', password: 'long enough pw' },
  });
  assert.equal(bad.statusCode, 403);

  const { cookie } = await owner(t);
  const me = await call(t, cookie, 'GET', '/api/auth/me');
  assert.equal(me.json().email, 'sam@example.test');
  assert.equal(me.json().scope, 'full');
  const buckets = (await call(t, cookie, 'GET', '/api/buckets')).json();
  assert.deepEqual(buckets, [], 'nobody starts with any buckets');

  const { token } = createClaimToken(t.db);
  const again = await t.app.inject({
    method: 'POST', url: '/api/auth/owner', headers: { origin: PUBLIC_URL },
    payload: { claim: token, name: 'Second', email: 'second@example.test', password: 'long enough pw' },
  });
  assert.equal(again.statusCode, 409);
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/auth/me' })).statusCode, 401);
});

test('login, logout, and slowing down repeated failures', async () => {
  const t = await makeApp();
  await owner(t);
  const login = (password: string, ip = '10.0.0.1') => t.app.inject({
    method: 'POST', url: '/api/auth/login', remoteAddress: ip, headers: { origin: PUBLIC_URL },
    payload: { email: 'SAM@example.test', password },
  });

  const ok = await login('correct horse battery');
  assert.equal(ok.statusCode, 200);
  const cookie = sessionCookie(ok);
  assert.equal((await call(t, cookie, 'GET', '/api/state')).statusCode, 200);
  assert.equal((await call(t, cookie, 'POST', '/api/auth/logout')).statusCode, 200);
  assert.equal((await call(t, cookie, 'GET', '/api/state')).statusCode, 401);

  for (let i = 0; i < 6; i++) assert.equal((await login('wrong', '10.0.0.2')).statusCode, 401);
  const locked = await login('correct horse battery', '10.0.0.3');
  assert.equal(locked.statusCode, 429, 'the email address is locked after repeated failures, from any IP');
  assert.match(locked.json().error, /wait \d+ seconds/);
});

test('cookie requests that change something need the Origin; Bearer requests do not', async () => {
  const t = await makeApp();
  const { cookie, userId } = await owner(t);
  const accountId = seedAccount(t, userId);
  const body = { label: 'New bucket Tax', place: {}, actions: [{ type: 'addBucket', id: 'bucket-tax-01', accountId, name: 'Tax' }] };
  const noOrigin = await t.app.inject({ method: 'POST', url: '/api/actions', headers: { cookie }, payload: body });
  assert.equal(noOrigin.statusCode, 403);
  const wrong = await t.app.inject({ method: 'POST', url: '/api/actions', headers: { cookie, origin: 'https://evil.test' }, payload: body });
  assert.equal(wrong.statusCode, 403);
  const login = await t.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'sam@example.test', password: 'x' } });
  assert.equal(login.statusCode, 403, 'sign-in needs the Origin too');
  assert.equal((await call(t, cookie, 'POST', '/api/actions', body)).statusCode, 200);
  // GETs need no Origin.
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/state', headers: { cookie } })).statusCode, 200);
});

test('setup token: exchange, rotation, reuse revokes the chain, and scope setup is fenced off', { skip: 'agent setup is switched off for now (owner, 2026-12-01); register agentTokenRoutes in http/app.ts to bring it back' }, async () => {
  const t = await makeApp();
  const { cookie } = await owner(t);
  const created = await call(t, cookie, 'POST', '/api/auth/setup-tokens');
  assert.equal(created.statusCode, 200);
  const { token, expiresAt, prompt } = created.json();
  assert.ok(expiresAt > Date.now() + 29 * 60_000 && expiresAt <= Date.now() + 30 * 60_000);
  assert.equal(prompt.split(token).length - 1, 1, 'the prompt holds the token exactly once');
  assert.ok(prompt.includes(`${PUBLIC_URL}/api/agent-guide`) && prompt.includes(`${PUBLIC_URL}/api/auth/token`));

  const bearer = (access: string) => ({ authorization: `Bearer ${access}` });
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/accounts', headers: bearer(token) })).statusCode, 401, 'a setup token is not an access token');

  const exchange = (refresh: string) => t.app.inject({
    method: 'POST', url: '/api/auth/token', payload: { grant_type: 'refresh_token', refresh_token: refresh },
  });
  const first = await exchange(token);
  assert.equal(first.statusCode, 200);
  const g1 = first.json();
  assert.equal(g1.token_type, 'Bearer');
  assert.equal(g1.scope, 'setup');
  assert.equal(g1.expires_in, 3600);

  assert.equal((await t.app.inject({ method: 'GET', url: '/api/accounts', headers: bearer(g1.access_token) })).statusCode, 200);
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/status', headers: bearer(g1.access_token) })).statusCode, 200);
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(g1.access_token) })).json().scope, 'setup');
  // A Bearer POST needs no Origin.
  const added = await t.app.inject({ method: 'POST', url: '/api/buckets', headers: bearer(g1.access_token), payload: { name: 'Tax' } });
  assert.equal(added.statusCode, 200);

  // Scope 'setup' may not read mail, sort it, send it, or make more tokens.
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/state', headers: bearer(g1.access_token) })).statusCode, 403);
  const sort = await t.app.inject({
    method: 'POST', url: '/api/actions', headers: bearer(g1.access_token),
    payload: { label: 'x', actions: [{ type: 'addBucket', id: 'bucket-xyz-01', name: 'X' }] },
  });
  assert.equal(sort.statusCode, 403);
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/events', headers: bearer(g1.access_token) })).statusCode, 403);
  assert.equal((await t.app.inject({ method: 'POST', url: '/api/auth/setup-tokens', headers: bearer(g1.access_token) })).statusCode, 403);

  // Rotation: the refresh token gives a new pair, once.
  const second = await exchange(g1.refresh_token);
  assert.equal(second.statusCode, 200);
  const g2 = second.json();
  assert.notEqual(g2.refresh_token, g1.refresh_token);
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/accounts', headers: bearer(g2.access_token) })).statusCode, 200);

  // Reuse of a spent token revokes the whole chain.
  const reuse = await exchange(g1.refresh_token);
  assert.equal(reuse.statusCode, 400);
  assert.match(reuse.json().error, /revoked/);
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/accounts', headers: bearer(g2.access_token) })).statusCode, 401);
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/accounts', headers: bearer(g1.access_token) })).statusCode, 401);
  assert.equal((await exchange(g2.refresh_token)).statusCode, 400);
  assert.equal((await exchange(token)).statusCode, 400);
});
