// Search over threads in any status, and the contacts suggested for To and Cc. Every person here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Person, ThreadView } from '../src/types.ts';
import { newId } from '../src/crypto.ts';
import { call, makeApp, owner, seedAccount, type TestApp } from './core-helpers.ts';

let uid = 1000;

interface Mail { from?: Person; to?: Person[]; cc?: Person[]; subject?: string; body?: string; files?: string[]; date: number; mine?: boolean }

/** A thread with these messages, as the mail engine stores them. Returns the thread id. */
function thread(t: TestApp, userId: string, accountId: string, subject: string, status: string, mails: Mail[]): string {
  const id = newId();
  const last = mails.at(-1)!;
  const from = mails.findLast((m) => !m.mine)?.from ?? { name: '', email: '' };
  t.db.prepare(`INSERT INTO threads (id, user_id, account_id, subject, from_name, from_email, date, snippet,
      status, bucket_id, due, kicked_at, unread, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, NULL, NULL, NULL, 0, ?, ?)`).run(id, userId, accountId, subject, from.name, from.email, last.date, status, last.date, last.date);
  for (const m of mails) {
    uid += 1;
    const sender = m.from ?? { name: 'Sam', email: 'work@example.test' };
    t.db.prepare(`INSERT INTO messages (id, account_id, thread_id, folder_path, uidvalidity, uid, message_id, in_reply_to, references_json,
        subject, from_name, from_email, to_json, cc_json, date, body_text, snippet, attachments_json, mine, created_at)
      VALUES (?, ?, ?, 'INBOX', 1, ?, ?, NULL, '[]', ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?)`).run(
      newId(), accountId, id, uid, `${uid}@example.test`, m.subject ?? subject, sender.name, sender.email,
      JSON.stringify(m.to ?? []), JSON.stringify(m.cc ?? []), m.date, m.body ?? '',
      JSON.stringify((m.files ?? []).map((filename) => ({ filename, contentType: 'application/pdf', size: 1234 }))), m.mine ? 1 : 0, m.date);
  }
  return id;
}

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 1);
const robin = { name: 'Robin Vale', email: 'robin@vale.example' };
const jo = { name: 'Jo Park', email: 'jo@park.example' };

async function setup() {
  const t = await makeApp();
  const { cookie, userId } = await owner(t);
  const work = seedAccount(t, userId, 'work@example.test');
  const home = seedAccount(t, userId, 'home@example.test');
  return { t, cookie, userId, work, home };
}

test('search: every word, in subject, sender or text, any status, newest first', async () => {
  const { t, cookie, userId, work, home } = await setup();
  const shelf = thread(t, userId, work, 'Shelf order', 'done', [{ from: robin, body: 'The oak shelves ship Friday.', date: T0 }]);
  const invoice = thread(t, userId, work, 'Invoice 42', 'bucket', [{ from: jo, body: 'Please pay 100% by the 5th: see the invoice pagehttps://pay.example/42.', date: T0 + DAY }]);
  const binned = thread(t, userId, home, 'Garden party', 'trash', [{ from: robin, body: 'Bring a chair_back cushion.', date: T0 + 2 * DAY }]);
  const fresh = thread(t, userId, home, 'Oak table', 'inbox', [{ from: jo, body: 'Is it still for sale?', date: T0 + 3 * DAY }]);
  // Another user's mail never shows.
  t.db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('other-user', 'o@example.test', 'O', 'x', 0)").run();
  const theirs = seedAccount(t, 'other-user', 'other@example.test');
  thread(t, 'other-user', theirs, 'Oak flooring', 'inbox', [{ from: robin, body: 'oak', date: T0 + 4 * DAY }]);

  const search = async (q: string, accountId?: string) => {
    const qs = new URLSearchParams({ q, ...(accountId === undefined ? {} : { accountId }) });
    const res = await call(t, cookie, 'GET', `/api/search?${qs}`);
    assert.equal(res.statusCode, 200, res.body);
    return (res.json().threads as ThreadView[]).map((x) => x.id);
  };
  assert.deepEqual(await search('oak'), [fresh, shelf], 'subject or text, newest first');
  assert.deepEqual(await search('OAK Friday'), [shelf], 'every word, ignoring case');
  assert.deepEqual(await search('robin'), [binned, shelf], 'the sender\'s name, in any status');
  assert.deepEqual(await search('park.example'), [fresh, invoice], 'the sender\'s address');
  assert.deepEqual(await search('invoice page'), [invoice], 'link text matches');
  assert.deepEqual(await search('100%'), [invoice], '% is taken literally');
  assert.deepEqual(await search('0%'), [invoice]);
  assert.deepEqual(await search('b_n'), [], '_ is taken literally (it would match the "bin" in Robin)');
  assert.deepEqual(await search('chair_back'), [binned]);
  assert.deepEqual(await search('oak', home), [fresh]);
  assert.deepEqual(await search('nothing-like-this'), []);

  const full = (await call(t, cookie, 'GET', `/api/search?q=invoice`)).json().threads[0] as ThreadView;
  assert.deepEqual([full.status, full.messages.length, full.messages[0]!.from.email], ['bucket', 1, jo.email]);

  for (const q of ['', 'a', ' b ']) {
    const res = await call(t, cookie, 'GET', `/api/search?q=${encodeURIComponent(q)}`);
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error, 'Type at least 2 characters to search for.');
  }
  assert.equal((await call(t, cookie, 'GET', '/api/search')).statusCode, 400);
  assert.equal((await call(t, cookie, 'GET', `/api/search?q=oak&accountId=${theirs}`)).statusCode, 404);
});

test('search: recipients, file names and each email\'s own subject, field by field', async () => {
  const { t, cookie, userId, work } = await setup();
  const kim = { name: 'Kim "KJ" Lee', email: 'kim@lee.example' };
  const me = { name: 'Sam', email: 'work@example.test' };
  // Mail you sent to Kim only, never answered: filed as Done, and Kim is only in To.
  const toKim = thread(t, userId, work, 'Quote for the deck', 'done', [{ mine: true, from: me, to: [kim], body: 'Here it is.', date: T0 }]);
  // Robin wrote, with Jo in Cc and a file.
  const withFile = thread(t, userId, work, 'Plans', 'bucket', [
    { from: robin, to: [me], cc: [jo], body: 'Attached.', files: ['Floor-plan_v2.pdf'], date: T0 + DAY },
  ]);
  // A reply that changed the subject: the thread keeps its first one.
  const renamed = thread(t, userId, work, 'Lunch', 'inbox', [
    { from: robin, to: [me], body: 'Thursday?', date: T0 + 2 * DAY },
    { from: robin, to: [me], subject: 'Re: Lunch (moved to Friday)', body: 'Sorry.', date: T0 + 3 * DAY },
  ]);

  const search = async (q: string) => {
    const res = await call(t, cookie, 'GET', `/api/search?${new URLSearchParams({ q })}`);
    assert.equal(res.statusCode, 200, res.body);
    return (res.json().threads as ThreadView[]).map((x) => x.id);
  };
  assert.deepEqual(await search('kim'), [toKim], 'a name in To, on mail you sent');
  assert.deepEqual(await search('lee.example'), [toKim], 'an address in To');
  assert.deepEqual(await search('"KJ"'), [toKim], 'a quote, which the stored JSON escapes');
  assert.deepEqual(await search('Jo Park'), [withFile], 'a name in Cc');
  assert.deepEqual(await search('park.example'), [withFile], 'an address in Cc');
  assert.deepEqual(await search('floor-plan_v2'), [withFile], 'a file name');
  assert.deepEqual(await search('plan pdf'), [withFile]);
  assert.deepEqual(await search('kim deck'), [toKim], 'words can match different fields');
  assert.deepEqual(await search('moved friday'), [renamed], 'an email\'s own subject');
  for (const q of ['email', 'filename', 'contentType', 'size', 'application/pdf', '1234']) {
    assert.deepEqual(await search(q), [], `"${q}" is in the stored JSON but not in any field searched`);
  }
});

test('search returns at most 50 threads', async () => {
  const { t, cookie, userId, work } = await setup();
  for (let i = 0; i < 60; i++) thread(t, userId, work, `Receipt ${i}`, 'done', [{ from: jo, body: 'Thanks', date: T0 + i * DAY }]);
  const threads = (await call(t, cookie, 'GET', '/api/search?q=receipt')).json().threads as ThreadView[];
  assert.equal(threads.length, 50);
  assert.equal(threads[0]!.subject, 'Receipt 59');
});

test('contacts: people you wrote to first, then people who wrote to you; own and no-reply addresses left out', async () => {
  const { t, cookie, userId, work, home } = await setup();
  const kim = { name: 'Kim Lee', email: 'kim@lee.example' };
  thread(t, userId, work, 'Quote', 'done', [
    { from: robin, to: [{ name: 'Sam', email: 'work@example.test' }], date: T0 },
    { mine: true, to: [{ name: 'Robin', email: 'ROBIN@vale.example' }], cc: [kim, { name: '', email: 'home@example.test' }], date: T0 + DAY },
    { mine: true, to: [{ name: '', email: 'robin@vale.example' }], date: T0 + 2 * DAY },
  ]);
  thread(t, userId, home, 'News', 'inbox', [
    { from: { name: 'Shop', email: 'no-reply@shop.example' }, date: T0 + 5 * DAY },
    { from: { name: 'Shop', email: 'do_not_reply@shop.example' }, date: T0 + 5 * DAY },
    { from: { name: 'Mailer', email: 'MAILER-DAEMON@mx.example' }, date: T0 + 5 * DAY },
    { from: { name: 'Bounces', email: 'bounces+123@lists.example' }, date: T0 + 5 * DAY },
    { from: { name: 'Shop', email: 'shop.noreply@shop.example' }, date: T0 + 5 * DAY },
    { from: jo, date: T0 + 4 * DAY },
    { from: { name: 'Ada', email: 'ada@ada.example' }, date: T0 + 6 * DAY },
    { from: { name: '', email: '' }, date: T0 + 7 * DAY },
    { from: { name: 'Odd', email: 'not an address' }, date: T0 + 7 * DAY },
    { from: { name: 'x'.repeat(300), email: 'longname@ada.example' }, date: T0 + 3 * DAY },
  ]);
  const res = await call(t, cookie, 'GET', '/api/contacts');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().contacts, [
    // Written to twice: first. The latest non-empty name for that address, the address as last written.
    { name: 'Robin', email: 'robin@vale.example' },
    // Written to once.
    kim,
    // Wrote to you, the more recent first.
    { name: 'Ada', email: 'ada@ada.example' },
    jo,
    { name: '', email: 'longname@ada.example' },
  ]);
});

test('contacts and search on a few thousand emails', async (tc) => {
  const { t, cookie, userId, work } = await setup();
  const people = Array.from({ length: 400 }, (_, i) => ({ name: `Person ${i}`, email: `person${i}@example.org` }));
  t.db.exec('BEGIN');
  for (let i = 0; i < 600; i++) {
    const p = people[i % people.length]!;
    thread(t, userId, work, `Subject ${i}`, i % 3 === 0 ? 'done' : 'inbox', Array.from({ length: 6 }, (_, j) => j % 2 === 0
      ? { from: p, body: `Hello ${i}-${j} `.repeat(80), date: T0 + i * 1000 + j }
      : { mine: true, to: [p], cc: [people[(i + 7) % people.length]!], body: `Reply ${i}-${j} `.repeat(80), date: T0 + i * 1000 + j }));
  }
  t.db.exec('COMMIT');
  const n = t.db.prepare('SELECT COUNT(*) AS n FROM messages').get()!['n'];
  let start = performance.now();
  const contacts = (await call(t, cookie, 'GET', '/api/contacts')).json().contacts as Person[];
  const contactsMs = performance.now() - start;
  assert.equal(contacts.length, 400);
  start = performance.now();
  const found = (await call(t, cookie, 'GET', '/api/search?q=hello%20599-4')).json().threads as ThreadView[];
  const searchMs = performance.now() - start;
  assert.deepEqual(found.map((x) => x.subject), ['Subject 599']);
  start = performance.now();
  await call(t, cookie, 'GET', '/api/search?q=nothing%20matches%20this');
  const missMs = performance.now() - start;
  tc.diagnostic(`${n} messages: contacts ${contactsMs.toFixed(0)} ms, search ${searchMs.toFixed(0)} ms, search with no match ${missMs.toFixed(0)} ms`);
  assert.ok(contactsMs < 2000 && searchMs < 2000 && missMs < 2000);
});
