import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { decryptSecret } from '../src/crypto.ts';
import type { DiscoverDeps } from '../src/setup/discover.ts';
import { call, makeApp, owner, row } from './core-helpers.ts';

const settings = {
  email: 'sam@example.test',
  name: 'Sam Lee',
  imap: { host: 'imap.example.test', port: 993, tls: 'tls', username: 'sam@example.test', password: 'imap-secret-for-test' },
  smtp: { host: 'smtp.example.test', port: 465, tls: 'tls', username: 'sam@example.test', password: 'smtp-secret-for-test' },
};

test('accounts: add refused on a failed test, added on a passing one, changed and removed', async () => {
  const t = await makeApp();
  const { cookie } = await owner(t);

  t.engine.nextTest = { imap: { ok: true }, smtp: { ok: false, error: 'Authentication failed' } };
  const refused = await call(t, cookie, 'POST', '/api/accounts', settings);
  assert.equal(refused.statusCode, 422);
  assert.match(refused.json().error, /SMTP: Authentication failed/);
  assert.deepEqual(refused.json().test.smtp, { ok: false, error: 'Authentication failed' });
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM mail_accounts').get()!.n, 0);
  assert.deepEqual(t.engine.calls, ['test:sam@example.test']);

  t.engine.nextTest = { imap: { ok: true }, smtp: { ok: true } };
  const tested = await call(t, cookie, 'POST', '/api/accounts/test', settings);
  assert.deepEqual(tested.json(), { imap: { ok: true }, smtp: { ok: true } });

  const added = await call(t, cookie, 'POST', '/api/accounts', settings);
  assert.equal(added.statusCode, 200, added.body);
  const account = added.json();
  assert.deepEqual(Object.keys(account).sort(), ['email', 'id', 'lastSyncAt', 'name', 'position', 'short', 'syncError', 'syncState']);
  assert.equal(account.syncState, 'new');
  assert.ok(!added.body.includes('secret-for-test'), 'passwords are never returned');
  const stored = row(t, 'mail_accounts', account.id);
  assert.notEqual(stored.imap_password_enc, 'imap-secret-for-test');
  assert.equal(decryptSecret(t.ctx.config.secretKey, stored.imap_password_enc as string), 'imap-secret-for-test');
  assert.ok(t.engine.calls.includes(`added:${account.id}`));
  assert.equal((await call(t, cookie, 'POST', '/api/accounts', settings)).statusCode, 409, 'one account per address');

  t.engine.calls.length = 0;
  const renamed = await call(t, cookie, 'PATCH', `/api/accounts/${account.id}`, { name: 'Sam L.' });
  assert.equal(renamed.json().name, 'Sam L.');
  assert.equal(t.engine.calls.length, 0, 'a name change needs no test or reconnect');

  const newPassword = await call(t, cookie, 'PATCH', `/api/accounts/${account.id}`, { smtp: { password: 'new-smtp-secret' } });
  assert.equal(newPassword.statusCode, 200);
  assert.deepEqual(t.engine.calls, ['test:sam@example.test', `removed:${account.id}`, `added:${account.id}`]);
  assert.equal(decryptSecret(t.ctx.config.secretKey, row(t, 'mail_accounts', account.id).smtp_password_enc as string), 'new-smtp-secret');

  const extra = await call(t, cookie, 'POST', '/api/accounts', { ...settings, email: 'other@example.test', surprise: true });
  assert.equal(extra.statusCode, 400, 'unknown fields are refused');

  const removed = await call(t, cookie, 'DELETE', `/api/accounts/${account.id}`);
  assert.equal(removed.statusCode, 200);
  assert.ok(t.engine.calls.includes(`removed:${account.id}`));
  assert.deepEqual((await call(t, cookie, 'GET', '/api/accounts')).json(), []);
  assert.equal((await call(t, cookie, 'DELETE', `/api/accounts/${account.id}`)).statusCode, 404);
});

const AUTOCONFIG = `<?xml version="1.0"?>
<clientConfig version="1.1"><emailProvider id="example.test">
  <incomingServer type="pop3"><hostname>pop.example.test</hostname><port>995</port><socketType>SSL</socketType><username>%EMAILADDRESS%</username></incomingServer>
  <incomingServer type="imap"><hostname>imap.example.test</hostname><port>143</port><socketType>plain</socketType><username>%EMAILADDRESS%</username></incomingServer>
  <incomingServer type="imap"><hostname>imap.%EMAILDOMAIN%</hostname><port>993</port><socketType>SSL</socketType><username>%EMAILLOCALPART%</username></incomingServer>
  <outgoingServer type="smtp"><hostname>smtp.example.test</hostname><port>587</port><socketType>STARTTLS</socketType><username>%EMAILADDRESS%</username></outgoingServer>
</emailProvider></clientConfig>`;

function stub(pages: Record<string, string>, mx: Record<string, { exchange: string; priority: number }[]>): DiscoverDeps & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    fetch: (async (input: string | URL | Request) => {
      const url = String(input);
      asked.push(url);
      if (url.startsWith('https://autoconfig.example.test/')) throw new TypeError('fetch failed');
      const page = pages[url];
      return page === undefined ? new Response('not found', { status: 404 }) : new Response(page, { status: 200 });
    }) as typeof fetch,
    resolveMx: async (domain) => {
      const records = mx[domain];
      if (records === undefined) throw Object.assign(new Error(`queryMx ENODATA ${domain}`), { code: 'ENODATA' });
      return records;
    },
  };
}

test('discover: autoconfig, ISPDB, the MX host\'s ISPDB entry, and nothing found', async () => {
  const direct = stub({ 'https://autoconfig.direct.test/mail/config-v1.1.xml?emailaddress=kim%40direct.test': AUTOCONFIG }, {});
  const t1 = await makeApp(direct);
  const { cookie } = await owner(t1);
  const hit = await call(t1, cookie, 'GET', '/api/setup/discover?email=kim@direct.test');
  assert.equal(hit.statusCode, 200, hit.body);
  assert.deepEqual(hit.json(), {
    source: 'autoconfig',
    url: 'https://autoconfig.direct.test/mail/config-v1.1.xml?emailaddress=kim%40direct.test',
    imap: { host: 'imap.direct.test', port: 993, tls: 'tls', username: 'kim' },
    smtp: { host: 'smtp.example.test', port: 587, tls: 'starttls', username: 'kim@direct.test' },
  });

  const viaMx = stub({ 'https://autoconfig.thunderbird.net/v1.1/google.com': AUTOCONFIG }, { 'example.test': [{ exchange: 'alt1.aspmx.l.google.com', priority: 5 }, { exchange: 'aspmx.l.google.com', priority: 1 }] });
  const t2 = await makeApp(viaMx);
  const c2 = (await owner(t2)).cookie;
  const mx = await call(t2, c2, 'GET', '/api/setup/discover?email=sam@example.test');
  assert.equal(mx.statusCode, 200, mx.body);
  assert.equal(mx.json().source, 'ispdb-mx');
  assert.deepEqual(viaMx.asked, [
    'https://autoconfig.example.test/mail/config-v1.1.xml?emailaddress=sam%40example.test',
    'https://autoconfig.thunderbird.net/v1.1/example.test',
    'https://autoconfig.thunderbird.net/v1.1/google.com',
  ]);

  const nothing = await call(t2, c2, 'GET', '/api/setup/discover?email=kim@nowhere.test');
  assert.equal(nothing.statusCode, 404);
  assert.match(nothing.json().error, /ask the user/);
});

test('the OpenAPI document lists every API route', async () => {
  const t = await makeApp();
  const doc = (await t.app.inject({ method: 'GET', url: '/api/openapi.json' })).json();
  assert.equal(doc.openapi, '3.1.0');
  const listed = Object.entries(doc.paths as Record<string, Record<string, unknown>>)
    .flatMap(([path, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${path}`)).sort();
  assert.deepEqual(listed, [
    'DELETE /api/accounts/{id}', 'DELETE /api/auth/two-step', 'DELETE /api/buckets/{id}', 'DELETE /api/uploads/{id}', 'GET /api/accounts', 'GET /api/accounts/{id}/folders', 'GET /api/accounts/{id}/spam', 'GET /api/auth/me', 'GET /api/buckets', 'GET /api/compat', 'GET /api/contacts',
    'GET /api/events', 'GET /api/found/{ref}', 'GET /api/messages/{id}/attachments/{n}', 'GET /api/messages/{id}/html', 'GET /api/messages/{id}/original', 'GET /api/search', 'GET /api/search/server', 'GET /api/setup/discover', 'GET /api/state', 'GET /api/status', 'GET /api/threads/{id}', 'GET /api/threads/{id}/recipients', 'GET /api/uploads/{id}',
    'PATCH /api/accounts/{id}', 'PATCH /api/auth/me', 'PATCH /api/buckets/{id}', 'POST /api/accounts', 'POST /api/accounts/test', 'POST /api/actions',
    'POST /api/auth/login', 'POST /api/auth/logout', 'POST /api/auth/owner', 'POST /api/auth/password', 'POST /api/auth/two-step', 'POST /api/auth/two-step/secret',
    'POST /api/buckets', 'POST /api/compose', 'POST /api/found/{ref}/keep', 'POST /api/redo', 'POST /api/threads/{id}/forward', 'POST /api/threads/{id}/open', 'POST /api/threads/{id}/reply',
    'POST /api/undo', 'POST /api/uploads', 'PUT /api/accounts/{id}/folders',
  ]);
  for (const ops of Object.values(doc.paths as Record<string, Record<string, { summary?: string }>>)) {
    for (const op of Object.values(ops)) assert.ok(op.summary, 'every route has a summary');
  }
  // Agent setup is switched off for now (owner, 2026-12-01): none of its routes answer.
  for (const [method, url] of [['GET', '/api/agent-guide'], ['POST', '/api/auth/setup-tokens'], ['POST', '/api/auth/token'], ['POST', '/mcp']] as const) {
    assert.equal((await t.app.inject({ method, url })).statusCode, 404, url + ' is switched off');
  }
  assert.equal((await t.app.inject({ method: 'GET', url: '/' })).statusCode, 200, 'the web app is served');
  assert.equal((await t.app.inject({ method: 'GET', url: '/tools/import-mailspring.mjs' })).statusCode, 404);
});

test('MCP: list_accounts through the real Streamable HTTP transport with a setup-scope token', { skip: 'agent setup is switched off for now (owner, 2026-12-01); register agentTokenRoutes, guideRoutes and mcpRoutes in http/app.ts to bring it back' }, async (tc) => {
  const t = await makeApp();
  const { cookie } = await owner(t);
  await call(t, cookie, 'POST', '/api/accounts', settings);
  const { token } = (await call(t, cookie, 'POST', '/api/auth/setup-tokens')).json();
  const grant = (await t.app.inject({ method: 'POST', url: '/api/auth/token', payload: { grant_type: 'refresh_token', refresh_token: token } })).json();
  await t.app.listen({ host: '127.0.0.1', port: 0 });
  tc.after(() => t.app.close());
  const url = new URL(`http://127.0.0.1:${(t.app.server.address() as AddressInfo).port}/mcp`);

  const refused = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
  assert.equal(refused.status, 401);

  const client = new Client({ name: 'core-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${grant.access_token}` } } }));
  const tools = (await client.listTools()).tools.map((x) => x.name).sort();
  assert.deepEqual(tools, ['add_account', 'add_bucket', 'discover_settings', 'list_accounts', 'list_buckets', 'remove_account',
    'rename_bucket', 'sync_status', 'test_account', 'update_account', 'whoami']);
  const result = await client.callTool({ name: 'list_accounts', arguments: {} });
  const content = result.content as { type: string; text: string }[];
  const accounts = JSON.parse(content[0]!.text);
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].email, 'sam@example.test');
  assert.ok(!content[0]!.text.includes('secret-for-test'));

  const bad = await client.callTool({ name: 'rename_bucket', arguments: { id: 'no-such-bucket', name: 'X' } });
  assert.equal(bad.isError, true);
  assert.match((bad.content as { text: string }[])[0]!.text, /no-such-bucket/);

  await client.close();
});
