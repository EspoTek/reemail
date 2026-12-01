// A new setup token cancels the user's earlier unused one, so an old prompt left somewhere stops working.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDb } from '../src/db.ts';
import { createSetupToken, exchangeToken } from '../src/auth/tokens.ts';

test('making a new setup token cancels the earlier unused one, and only that one', () => {
  const db = openMemoryDb();
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'a@example.test', 'A', 'x', 0)").run();
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u2', 'b@example.test', 'B', 'x', 0)").run();
  const first = createSetupToken(db, 'u1');
  const other = createSetupToken(db, 'u2');
  const second = createSetupToken(db, 'u1');
  assert.throws(() => exchangeToken(db, first.token), /not recognised/);
  assert.equal(exchangeToken(db, second.token).token_type, 'Bearer');
  assert.equal(exchangeToken(db, other.token).token_type, 'Bearer', "another user's token is untouched");
});
