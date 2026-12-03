import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeApp } from './core-helpers.ts';

test('GET /api/compat answers anyone with the level the desktop apps are built with', async () => {
  const t = await makeApp();
  const res = await t.app.inject({ method: 'GET', url: '/api/compat' });
  assert.equal(res.statusCode, 200);
  const { compat } = JSON.parse(readFileSync(new URL('../../desktop/src/compat.json', import.meta.url), 'utf8')) as { compat: number };
  assert.ok(Number.isInteger(compat) && compat >= 1);
  assert.deepEqual(res.json(), { compat });
});
