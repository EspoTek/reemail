import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PUBLIC_URL, call, makeApp, owner, sessionCookie, type TestApp } from './core-helpers.ts';

function login(t: TestApp, email: string, password: string) {
  return t.app.inject({ method: 'POST', url: '/api/auth/login', headers: { origin: PUBLIC_URL }, payload: { email, password } });
}

test('changing the password: needs the current one, ends every other sign-in, keeps this one', async () => {
  const t = await makeApp();
  const { cookie: here, userId } = await owner(t);
  const laptop = sessionCookie(await login(t, 'sam@example.test', 'correct horse battery'));
  t.db.prepare("INSERT INTO tokens (token_hash, user_id, kind, scope, label, created_at, expires_at, used_at) VALUES ('h', ?, 'access', 'full', 'chain:x', 0, ?, NULL)")
    .run(userId, Date.now() + 60_000);

  const wrong = await call(t, here, 'POST', '/api/auth/password', { currentPassword: 'not it', newPassword: 'a brand new password' });
  assert.equal(wrong.statusCode, 403, 'not 401: to the apps a 401 means the sign-in ended');
  assert.equal(wrong.json().error, 'That is not your current password.');
  assert.equal((await call(t, laptop, 'GET', '/api/state')).statusCode, 200, 'a refused change ends nothing');

  const short = await call(t, here, 'POST', '/api/auth/password', { currentPassword: 'correct horse battery', newPassword: 'short' });
  assert.equal(short.statusCode, 400);

  const ok = await call(t, here, 'POST', '/api/auth/password', { currentPassword: 'correct horse battery', newPassword: 'a brand new password' });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), { signedOut: 2 }, 'the laptop session and the agent token');
  assert.equal((await call(t, here, 'GET', '/api/state')).statusCode, 200, 'this sign-in stays');
  assert.equal((await call(t, laptop, 'GET', '/api/state')).statusCode, 401, 'every other sign-in ends');
  assert.equal((t.db.prepare('SELECT COUNT(*) AS n FROM tokens WHERE user_id = ?').get(userId) as { n: number }).n, 0);

  assert.equal((await login(t, 'sam@example.test', 'correct horse battery')).statusCode, 401, 'the old password no longer works');
  assert.equal((await login(t, 'sam@example.test', 'a brand new password')).statusCode, 200);
});

test('wrong current passwords are slowed down per user', async () => {
  const t = await makeApp();
  const { cookie } = await owner(t);
  for (let i = 0; i < 6; i++) {
    assert.equal((await call(t, cookie, 'PATCH', '/api/auth/me', { currentPassword: 'guess', name: 'Sam', email: 'sam@example.test' })).statusCode, 403);
  }
  const locked = await call(t, cookie, 'POST', '/api/auth/password', { currentPassword: 'correct horse battery', newPassword: 'a brand new password' });
  assert.equal(locked.statusCode, 429, 'locked even with the right password, on the other form too');
  assert.match(locked.json().error, /wait \d+ seconds/);
});

test('changing the name and sign-in email', async () => {
  const t = await makeApp();
  const { cookie, userId } = await owner(t);

  const wrong = await call(t, cookie, 'PATCH', '/api/auth/me', { currentPassword: 'nope', name: 'Sam Rivera', email: 'rivera@example.test' });
  assert.equal(wrong.statusCode, 403);
  assert.equal((await call(t, cookie, 'GET', '/api/auth/me')).json().email, 'sam@example.test', 'nothing changed');

  const blank = await call(t, cookie, 'PATCH', '/api/auth/me', { currentPassword: 'correct horse battery', name: '   ', email: 'rivera@example.test' });
  assert.equal(blank.statusCode, 400);

  const ok = await call(t, cookie, 'PATCH', '/api/auth/me', { currentPassword: 'correct horse battery', name: ' Sam Rivera ', email: 'rivera@example.test' });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), { id: userId, email: 'rivera@example.test', name: 'Sam Rivera', twoStep: null });
  assert.equal((await call(t, cookie, 'GET', '/api/state')).statusCode, 200, 'the change keeps this sign-in');
  assert.equal((await login(t, 'sam@example.test', 'correct horse battery')).statusCode, 401, 'the old email no longer signs in');
  assert.equal((await login(t, 'Rivera@Example.test', 'correct horse battery')).statusCode, 200, 'the new one does, in any case');

  t.db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('other', 'kim@example.test', 'Kim', 'scrypt$1$1$1$x$y', 0)").run();
  const taken = await call(t, cookie, 'PATCH', '/api/auth/me', { currentPassword: 'correct horse battery', name: 'Sam', email: 'KIM@example.test' });
  assert.equal(taken.statusCode, 409);
});

test('the login settings take a browser or desktop sign-in and the Origin, never a Bearer token', async () => {
  const t = await makeApp();
  const { cookie } = await owner(t);
  const body = { currentPassword: 'correct horse battery', newPassword: 'a brand new password' };
  const noOrigin = await t.app.inject({ method: 'POST', url: '/api/auth/password', headers: { cookie }, payload: body });
  assert.equal(noOrigin.statusCode, 403);
  const anon = await t.app.inject({ method: 'POST', url: '/api/auth/password', headers: { origin: PUBLIC_URL }, payload: body });
  assert.equal(anon.statusCode, 401);
});
