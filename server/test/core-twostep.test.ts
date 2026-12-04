import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PUBLIC_URL, call, makeApp, owner, sessionCookie, type TestApp } from './core-helpers.ts';
import { stepAt, totpCode } from '../src/auth/twostep.ts';

const PASSWORD = 'correct horse battery';

function login(t: TestApp, payload: { email: string; password: string; code?: string }) {
  return t.app.inject({ method: 'POST', url: '/api/auth/login', headers: { origin: PUBLIC_URL }, payload });
}

/** The code the app shows `d` steps from now. */
function codeAt(secret: string, d: number): string {
  return totpCode(secret, stepAt(Date.now()) + d);
}

/** Turn two-step sign-in on for the owner. Uses up the code for this step. */
async function turnOn(t: TestApp, cookie: string): Promise<{ secret: string; recoveryCodes: string[] }> {
  const made = await call(t, cookie, 'POST', '/api/auth/two-step/secret');
  assert.equal(made.statusCode, 200);
  const { secret } = made.json();
  const on = await call(t, cookie, 'POST', '/api/auth/two-step', { currentPassword: PASSWORD, secret, code: codeAt(secret, 0) });
  assert.equal(on.statusCode, 200, on.body);
  return { secret, recoveryCodes: on.json().recoveryCodes };
}

test('the code matches RFC 6238\'s SHA-1 test vector', () => {
  // The RFC's secret is the ASCII "12345678901234567890"; at 59 s its 8-digit code is 94287082.
  assert.equal(totpCode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', stepAt(59_000)), '287082');
  assert.equal(totpCode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', stepAt(1_111_111_109_000)), '081804');
});

test('turning two-step sign-in on: a secret, then the password and a code from the app', async () => {
  const t = await makeApp();
  const { cookie, userId } = await owner(t);
  assert.equal((await call(t, cookie, 'GET', '/api/auth/me')).json().twoStep, null, 'off to start with');

  const made = (await call(t, cookie, 'POST', '/api/auth/two-step/secret')).json();
  assert.match(made.secret, /^[A-Z2-7]{32}$/);
  assert.equal(made.uri, `otpauth://totp/reemail:sam%40example.test?secret=${made.secret}&issuer=reemail&algorithm=SHA1&digits=6&period=30`);
  assert.equal(t.db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(userId)!.totp_secret, null, 'nothing is stored until it is confirmed');

  const wrongPw = await call(t, cookie, 'POST', '/api/auth/two-step', { currentPassword: 'nope', secret: made.secret, code: codeAt(made.secret, 0) });
  assert.equal(wrongPw.statusCode, 403);
  const wrongCode = await call(t, cookie, 'POST', '/api/auth/two-step', { currentPassword: PASSWORD, secret: made.secret, code: codeAt(made.secret, 5) });
  assert.equal(wrongCode.statusCode, 422);
  assert.equal(wrongCode.json().error, 'That code did not match, so check your authenticator app for a fresh one and try again.');
  const forged = await call(t, cookie, 'POST', '/api/auth/two-step', { currentPassword: PASSWORD, secret: 'not base32!', code: '123456' });
  assert.equal(forged.statusCode, 400);
  assert.equal((await call(t, cookie, 'GET', '/api/auth/me')).json().twoStep, null);

  const on = await call(t, cookie, 'POST', '/api/auth/two-step', { currentPassword: PASSWORD, secret: made.secret, code: codeAt(made.secret, -1) });
  assert.equal(on.statusCode, 200, 'a code from the step before still counts (phone clock drift)');
  const codes: string[] = on.json().recoveryCodes;
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10);
  for (const c of codes) assert.match(c, /^[a-hjkmnp-z2-9]{4}-[a-hjkmnp-z2-9]{4}$/);
  assert.deepEqual((await call(t, cookie, 'GET', '/api/auth/me')).json().twoStep, { recoveryCodesLeft: 10 });
  assert.deepEqual((await call(t, cookie, 'GET', '/api/state')).json().user.twoStep, { recoveryCodesLeft: 10 });
  const stored = t.db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(userId)!.totp_secret as string;
  assert.ok(!stored.includes(made.secret), 'the secret is stored encrypted');
  assert.equal((await call(t, cookie, 'GET', '/api/state')).statusCode, 200, 'this sign-in stays');

  assert.equal((await call(t, cookie, 'POST', '/api/auth/two-step/secret')).statusCode, 409, 'already on');
});

test('signing in with two-step sign-in on asks for a code, and each code works once', async () => {
  const t = await makeApp();
  const { cookie } = await owner(t);
  const { secret } = await turnOn(t, cookie);

  const first = await login(t, { email: 'sam@example.test', password: PASSWORD });
  assert.equal(first.statusCode, 200);
  assert.deepEqual(first.json(), { needsCode: true });
  assert.equal(first.cookies.length, 0, 'a right password alone signs nothing in');

  const wrongPw = await login(t, { email: 'sam@example.test', password: 'nope', code: codeAt(secret, 1) });
  assert.equal(wrongPw.statusCode, 401);
  assert.equal(wrongPw.json().error, 'That email address and password do not match.');

  const wrong = await login(t, { email: 'sam@example.test', password: PASSWORD, code: '000000' === codeAt(secret, 1) ? '111111' : '000000' });
  assert.equal(wrong.statusCode, 401);
  assert.equal(wrong.json().error, 'That code did not match, so check your authenticator app for a fresh one and try again.');

  const replay = await login(t, { email: 'sam@example.test', password: PASSWORD, code: codeAt(secret, 0) });
  assert.equal(replay.statusCode, 401, 'the code that turned it on is used up');

  const ok = await login(t, { email: 'sam@example.test', password: PASSWORD, code: ' ' + codeAt(secret, 1).replace(/^(...)/, '$1 ') + ' ' });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json().twoStep, { recoveryCodesLeft: 10 });
  assert.equal((await call(t, sessionCookie(ok), 'GET', '/api/state')).statusCode, 200);

  const again = await login(t, { email: 'sam@example.test', password: PASSWORD, code: codeAt(secret, 1) });
  assert.equal(again.statusCode, 401, 'and that one is used up now too');
});

test('a recovery code signs in once', async () => {
  const t = await makeApp();
  const { cookie } = await owner(t);
  const { recoveryCodes } = await turnOn(t, cookie);

  const ok = await login(t, { email: 'sam@example.test', password: PASSWORD, code: recoveryCodes[3]!.toUpperCase().replace('-', ' ') });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(ok.json().twoStep, { recoveryCodesLeft: 9 });
  const reused = await login(t, { email: 'sam@example.test', password: PASSWORD, code: recoveryCodes[3]! });
  assert.equal(reused.statusCode, 401);
  assert.equal(reused.json().error, 'That recovery code has already been used, so try another one from your list.');
  const mistyped = await login(t, { email: 'sam@example.test', password: PASSWORD, code: 'abcd-efgh' });
  assert.equal(mistyped.json().error, 'That recovery code did not match, so check the spelling or try another one from your list.');
});

test('wrong codes at sign-in are slowed down, and a right password does not clear them', async () => {
  const t = await makeApp();
  const { cookie } = await owner(t);
  const { secret } = await turnOn(t, cookie);
  const bad = codeAt(secret, 1) === '000000' ? '111111' : '000000';
  for (let i = 0; i < 6; i++) {
    assert.equal((await login(t, { email: 'sam@example.test', password: PASSWORD })).statusCode, 200);
    assert.equal((await login(t, { email: 'sam@example.test', password: PASSWORD, code: bad })).statusCode, 401);
  }
  const locked = await login(t, { email: 'sam@example.test', password: PASSWORD, code: codeAt(secret, 1) });
  assert.equal(locked.statusCode, 429);
});

test('turning two-step sign-in off needs the password and a code', async () => {
  const t = await makeApp();
  const { cookie, userId } = await owner(t);
  const { secret, recoveryCodes } = await turnOn(t, cookie);

  assert.equal((await call(t, cookie, 'DELETE', '/api/auth/two-step', { currentPassword: 'nope', code: codeAt(secret, 1) })).statusCode, 403);
  assert.equal((await call(t, cookie, 'DELETE', '/api/auth/two-step', { currentPassword: PASSWORD, code: 'zzzz-zzzz' })).statusCode, 422);
  assert.notEqual((await call(t, cookie, 'GET', '/api/auth/me')).json().twoStep, null, 'still on');

  const off = await call(t, cookie, 'DELETE', '/api/auth/two-step', { currentPassword: PASSWORD, code: recoveryCodes[0]! });
  assert.equal(off.statusCode, 200);
  assert.equal(off.json().twoStep, null);
  assert.equal((t.db.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ?').get(userId) as { n: number }).n, 0);
  assert.deepEqual(Object.keys((await login(t, { email: 'sam@example.test', password: PASSWORD })).json()).sort(), ['email', 'id', 'name', 'twoStep']);
  assert.equal((await call(t, cookie, 'DELETE', '/api/auth/two-step', { currentPassword: PASSWORD, code: '123456' })).statusCode, 409);
});

