// The sending routes' HTTP side: uploads (any file type as the raw body), taking one off, who a reply goes to,
// and the drafts the send routes accept. Sending itself is in mail-send.test.ts (against a local SMTP server).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, owner, call, seedAccount, seedThread, PUBLIC_URL } from './core-helpers.ts';

function upload(t: Awaited<ReturnType<typeof makeApp>>, cookie: string, name: string, type: string, body: Buffer) {
  return t.app.inject({
    method: 'POST', url: `/api/uploads?name=${encodeURIComponent(name)}`,
    headers: { cookie, origin: PUBLIC_URL, 'content-type': type }, payload: body,
  });
}

test('uploads: any file type is stored as it came, listed by id, and can be taken off again', async () => {
  const t = await makeApp();
  const { cookie, userId } = await owner(t);
  // JSON and form types too: the upload route must not parse them.
  for (const [name, type, body] of [
    ['quote.pdf', 'application/pdf', Buffer.from('%PDF-1.4')],
    ['data.json', 'application/json', Buffer.from('{"not": "parsed"')],
    ['../../etc/form.txt', 'application/x-www-form-urlencoded', Buffer.from('a=1&b=2')],
  ] as const) {
    const res = await upload(t, cookie, name, type, body);
    assert.equal(res.statusCode, 200, res.body);
    const out = res.json();
    assert.deepEqual([out.name, out.size, out.contentType], [name.split('/').pop(), body.length, type]);
    const row = t.db.prepare('SELECT user_id, data FROM uploads WHERE id = ?').get(out.id) as { user_id: string; data: Uint8Array };
    assert.equal(row.user_id, userId);
    assert.ok(Buffer.from(row.data).equals(body));
  }
  const id = (t.db.prepare('SELECT id FROM uploads LIMIT 1').get() as { id: string }).id;
  // Non-image uploads download as octet-stream; safe images open inline with sandbox CSP.
  const dl = await t.app.inject({ method: 'GET', url: `/api/uploads/${id}`, headers: { cookie } });
  assert.equal(dl.statusCode, 200);
  assert.equal(dl.headers['content-type'], 'application/octet-stream');
  assert.match(String(dl.headers['content-disposition']), /^attachment;/);
  const pngBytes = Buffer.from('89504e470d0a1a0a', 'hex');
  const imgUp = await upload(t, cookie, 'shot.png', 'image/png', pngBytes);
  const imgId = imgUp.json().id as string;
  const imgGet = await t.app.inject({ method: 'GET', url: `/api/uploads/${imgId}`, headers: { cookie } });
  assert.equal(imgGet.statusCode, 200);
  assert.equal(imgGet.headers['content-type'], 'image/png');
  assert.equal(imgGet.headers['content-security-policy'], 'sandbox');
  assert.equal(imgGet.headers['x-content-type-options'], 'nosniff');
  assert.match(String(imgGet.headers['content-disposition']), /^inline;/);
  assert.ok(imgGet.rawPayload.equals(pngBytes));
  assert.equal((await t.app.inject({ method: 'GET', url: `/api/uploads/${imgId}` })).statusCode, 401);

  assert.equal((await call(t, cookie, 'DELETE', `/api/uploads/${id}`)).statusCode, 200);
  assert.equal((await call(t, cookie, 'DELETE', `/api/uploads/${id}`)).statusCode, 404);
  assert.equal((await t.app.inject({ method: 'GET', url: `/api/uploads/${id}`, headers: { cookie } })).statusCode, 404);
});

test('uploads: over 18 MB is a 413 with a sentence; a missing type, a missing name or another origin is refused', async () => {
  const t = await makeApp();
  const { cookie } = await owner(t);
  const big = await upload(t, cookie, 'big.bin', 'application/octet-stream', Buffer.alloc(18 * 1024 * 1024 + 1));
  assert.equal(big.statusCode, 413);
  assert.match(big.json().error, /bigger than the 18 MB one email can carry/);
  const exact = await upload(t, cookie, 'max.bin', 'application/octet-stream', Buffer.alloc(18 * 1024 * 1024));
  assert.equal(exact.statusCode, 200);
  const badType = await upload(t, cookie, 'x', 'not a type', Buffer.from('x'));
  assert.deepEqual([badType.statusCode, badType.json().error], [415, 'Send the file\'s type as Content-Type.']);
  const noName = await t.app.inject({ method: 'POST', url: '/api/uploads', headers: { cookie, origin: PUBLIC_URL, 'content-type': 'text/plain' }, payload: 'x' });
  assert.equal(noName.statusCode, 400);
  const elsewhere = await t.app.inject({ method: 'POST', url: '/api/uploads?name=x', headers: { cookie, origin: 'https://evil.example', 'content-type': 'text/plain' }, payload: 'x' });
  assert.equal(elsewhere.statusCode, 403);
  const signedOut = await t.app.inject({ method: 'POST', url: '/api/uploads?name=x', headers: { origin: PUBLIC_URL, 'content-type': 'text/plain' }, payload: 'x' });
  assert.equal(signedOut.statusCode, 401);
});

test('uploads older than a day are deleted when the next one comes in', async () => {
  const t = await makeApp();
  const { cookie, userId } = await owner(t);
  t.db.prepare("INSERT INTO uploads (id, user_id, name, content_type, size, data, created_at) VALUES ('old', ?, 'o.txt', 'text/plain', 1, ?, ?)")
    .run(userId, Buffer.from('o'), Date.now() - 25 * 60 * 60 * 1000);
  assert.equal((await upload(t, cookie, 'new.txt', 'text/plain', Buffer.from('n'))).statusCode, 200);
  assert.deepEqual(t.db.prepare('SELECT name FROM uploads').all().map(r => (r as { name: string }).name), ['new.txt']);
});

test('recipients route, and the draft shape the send routes take', async () => {
  const t = await makeApp();
  const { cookie, userId } = await owner(t);
  const accountId = seedAccount(t, userId);
  const threadId = seedThread(t, userId, accountId);
  const res = await call(t, cookie, 'GET', `/api/threads/${threadId}/recipients`);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().reply, { to: [{ name: 'Jules Vendor', email: 'jules@vendor.test' }], cc: [] });
  // The old reply body ({ text } alone or { text, ... }) and unknown fields are refused before reaching the engine.
  assert.equal((await call(t, cookie, 'POST', `/api/threads/${threadId}/reply`, { text: 'hi' })).statusCode, 400);
  assert.equal((await call(t, cookie, 'POST', `/api/threads/${threadId}/reply`, { text: 'hi', to: [{ name: '', email: 'jules@vendor.test' }], cc: [], attachments: [], timeZone: 'Europe/Paris' })).statusCode, 400);
  const bad = await call(t, cookie, 'POST', `/api/threads/${threadId}/reply`, { html: 'hi', to: [{ name: '', email: 'not an address' }], cc: [], attachments: [], timeZone: 'Europe/Paris' });
  assert.equal(bad.statusCode, 400);
  // A reply or forward says the writer's time zone (the quoted email's date is written in it).
  const valid = { html: 'hi', to: [{ name: '', email: 'jules@vendor.test' }], cc: [], attachments: [] };
  assert.equal((await call(t, cookie, 'POST', `/api/threads/${threadId}/reply`, valid)).statusCode, 400);
  assert.equal((await call(t, cookie, 'POST', `/api/threads/${threadId}/forward`, valid)).statusCode, 400);
  assert.equal((await call(t, cookie, 'POST', '/api/compose', { accountId, subject: 'x', ...valid, timeZone: 'Europe/Paris' })).statusCode, 400, 'a new email quotes nothing');
  const composeBad = await call(t, cookie, 'POST', '/api/compose', { accountId, subject: 'x', html: 'hi', to: [], cc: [], attachments: [], extra: 1 });
  assert.equal(composeBad.statusCode, 400);
});
