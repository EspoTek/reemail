// Fetching a stored message's source from the mail server (fetchSource), and the two routes built on it: an attachment,
// and the email as it was sent. End to end against the fake IMAP server on 127.0.0.1, never a real mailbox. Every
// person and address here is invented.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { randomBytes } from 'node:crypto';
import type { DB } from '../src/db.ts';
import { openMemoryDb } from '../src/db.ts';
import { encryptSecret } from '../src/crypto.ts';
import type { Config } from '../src/config.ts';
import type { MailEngine } from '../src/types.ts';
import { createMailEngineWith } from '../src/mail/index.ts';
import { AS_SENT_CSP, AS_SENT_STYLE, authResults } from '../src/api/messages.ts';
import { FakeImap, PASSWORD, eml, waitFor } from './mail-fake-imap.ts';
import { call, makeApp, owner } from './core-helpers.ts';

const WRITES = ['SELECT', 'STORE', 'UID STORE', 'COPY', 'UID COPY', 'MOVE', 'UID MOVE', 'EXPUNGE', 'UID EXPUNGE', 'CREATE', 'DELETE', 'RENAME', 'APPEND'];

let imap: FakeImap;
before(async () => {
  imap = new FakeImap();
  await imap.listen();
});
after(async () => imap.close());

/** An account on the fake server for user `userId` in `db`, and a mail engine for it (stopped when the test ends). */
function engineFor(t: TestContext, db: DB, userId: string, key: Buffer, password = PASSWORD, imapSilenceMs = 60_000): { engine: MailEngine; log: string[] } {
  db.prepare(`INSERT INTO mail_accounts (id, user_id, email, name, position, imap_host, imap_port, imap_tls, imap_username, imap_password_enc,
                smtp_host, smtp_port, smtp_tls, smtp_username, smtp_password_enc, created_at, sync_state)
              VALUES ('a1', ?, 'sam@example.com', 'Sam Ortega', 0, '127.0.0.1', ?, 'tls', 'sam', ?, '127.0.0.1', 1, 'tls', 'sam', ?, 0, 'new')`)
    .run(userId, imap.port, encryptSecret(key, password), encryptSecret(key, PASSWORD));
  const log: string[] = [];
  const config: Config = { dataDir: '/nonexistent', secretKey: key, host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1' };
  const engine = createMailEngineWith({ db, config, events: { threadsChanged() {}, arrival() {}, accountChanged() {} } },
    { tls: { rejectUnauthorized: false }, sentCopyDelayMs: 10_000, imapSilenceMs, log: line => { log.push(line); } });
  t.after(() => engine.stop());
  return { engine, log };
}

function world(t: TestContext, password = PASSWORD, imapSilenceMs = 60_000) {
  const db = openMemoryDb();
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'sam@example.com', 'Sam', 'x', 0)").run();
  return { db, ...engineFor(t, db, 'u1', randomBytes(32), password, imapSilenceMs) };
}

const rowOf = (db: DB, messageId: string) => {
  const r = db.prepare('SELECT id, folder_path, uid FROM messages WHERE message_id = ?').get(messageId) as { id: string; folder_path: string; uid: number } | undefined;
  if (r === undefined) throw new Error(`no stored message ${messageId}`);
  return r;
};
const syncState = (db: DB) => (db.prepare("SELECT sync_state FROM mail_accounts WHERE id = 'a1'").get() as { sync_state: string }).sync_state;
const uidIn = (box: string, messageId: string) => imap.boxes.get(box)!.messages.find(m => m.raw.includes(`<${messageId}>`))!.uid;
const status = (err: unknown) => (err as { statusCode?: number }).statusCode;
const fresh = () => { imap.boxes.get('INBOX')!.messages.length = 0; imap.commands.length = 0; imap.lines.length = 0; };

test('fetchSource: at its UID, by Message-ID when it moved within its folder, gone, folder deleted, not yet on the server, not yours', async (t) => {
  fresh();
  const now = Date.now();
  const raw1 = eml({ id: 'src-1@example.org', from: 'Robin Vale <robin@example.org>', subject: 'Shelf order', date: new Date(now - 3_600_000), body: 'Twelve shelves.' });
  imap.add('INBOX', raw1);
  imap.add('INBOX', eml({ id: 'src-2@example.org', from: 'Robin Vale <robin@example.org>', subject: 'Quote', date: new Date(now - 1_800_000) }));
  imap.add('INBOX', eml({ id: 'src-3@example.net', from: 'Jo Park <jo@example.net>', subject: 'Lunch?', date: new Date(now - 600_000) }));
  const { db, engine } = world(t);
  await engine.start();
  await waitFor('the first sync', () => syncState(db) === 'ok');

  // At its UID: the exact bytes the server holds.
  const one = rowOf(db, 'src-1@example.org');
  assert.ok((await engine.fetchSource('u1', one.id)).equals(Buffer.from(raw1.replace(/\r?\n/g, '\r\n'))));

  // Moved within INBOX by another mail client (a new UID): found by its Message-ID.
  const two = rowOf(db, 'src-2@example.org');
  const newUid = imap.moveAside('INBOX', two.uid, 'INBOX');
  assert.notEqual(newUid, two.uid);
  assert.match((await engine.fetchSource('u1', two.id)).toString(), /Message-ID: <src-2@example.org>/);

  // Deleted in another mail client: 404.
  const three = rowOf(db, 'src-3@example.net');
  imap.remove('INBOX', three.uid);
  await assert.rejects(engine.fetchSource('u1', three.id), (err: Error) => status(err) === 404 && err.message === 'This email is no longer on the mail server.');

  // In a folder that has since been deleted: 404, and the account carries on (back on INBOX).
  imap.addBox('Old', 77).messages.push({ uid: 5, flags: new Set(), internalDate: new Date(), raw: Buffer.from('x') });
  db.prepare("UPDATE messages SET folder_path = 'Old', uidvalidity = 77, uid = 5 WHERE id = ?").run(one.id);
  imap.boxes.delete('Old');
  await assert.rejects(engine.fetchSource('u1', one.id), (err: Error) => status(err) === 404);
  imap.add('INBOX', eml({ id: 'src-4@example.net', from: 'Jo Park <jo@example.net>', subject: 'Re: Lunch?', date: new Date() }));
  await waitFor('new mail after the reads', () => db.prepare("SELECT 1 FROM messages WHERE message_id = 'src-4@example.net'").get() !== undefined);

  // A reply sent from reemail and not seen in Sent yet: 409.
  db.prepare("UPDATE messages SET folder_path = '', uid = 0 WHERE id = ?").run(two.id);
  await assert.rejects(engine.fetchSource('u1', two.id), (err: Error) => status(err) === 409 && err.message === "This email isn't on the mail server yet.");

  // Someone else's message, or no such message: 404 without touching the server.
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u2', 'kim@example.biz', 'Kim', 'x', 0)").run();
  await assert.rejects(engine.fetchSource('u2', three.id), (err: Error) => status(err) === 404 && err.message === 'That email was not found.');
  await assert.rejects(engine.fetchSource('u1', 'nope'), (err: Error) => status(err) === 404);

  // Read-only throughout: every open was an EXAMINE, the source came with BODY.PEEK[].
  for (const w of WRITES) assert.ok(!imap.commands.includes(w), `sent ${w}`);
  assert.ok(imap.lines.some(l => /^UID FETCH \S+ \(UID BODY\.PEEK\[\]\)$/.test(l)), imap.lines.join('\n'));
  assert.ok(imap.lines.some(l => l.toLowerCase() === 'uid search header message-id <src-2@example.org>'), imap.lines.join('\n'));
});

test('fetchSource: an account that is not connected answers 503 with a sentence', async (t) => {
  fresh();
  imap.add('INBOX', eml({ id: 'off-1@example.org', from: 'Robin Vale <robin@example.org>', subject: 'Hi', date: new Date() }));
  const { db, engine } = world(t, 'wrong-password');
  db.prepare(`INSERT INTO threads (id, user_id, account_id, subject, from_name, from_email, date, snippet, status, unread, created_at, updated_at)
              VALUES ('t1', 'u1', 'a1', 'Hi', 'Robin', 'robin@example.org', 0, '', 'inbox', 0, 0, 0)`).run();
  db.prepare(`INSERT INTO messages (id, account_id, thread_id, folder_path, uidvalidity, uid, message_id, references_json, subject, from_name, from_email,
                to_json, cc_json, date, body_text, snippet, attachments_json, mine, created_at)
              VALUES ('m1', 'a1', 't1', 'INBOX', 11, 1, 'off-1@example.org', '[]', 'Hi', 'Robin', 'robin@example.org', '[]', '[]', 0, '', '', '[]', 0, 0)`).run();
  await engine.start();
  await waitFor('the error state', () => syncState(db) === 'error');
  await assert.rejects(engine.fetchSource('u1', 'm1'), (err: Error) =>
    status(err) === 503 && err.message === "sam@example.com isn't connected right now, so this email can't be fetched from the mail server.");
});

test('fetchSource: when the mail server stops answering, the email is read over the next connection', async (t) => {
  fresh();
  const raw = eml({ id: 'quiet-1@example.org', from: 'Robin Vale <robin@example.org>', subject: 'Shelf order', date: new Date(), body: 'Twelve shelves.' });
  imap.add('INBOX', raw);
  // A second of silence stands for the minute production allows.
  const { db, engine, log } = world(t, PASSWORD, 1_000);
  await engine.start();
  await waitFor('the first sync', () => syncState(db) === 'ok');
  const id = rowOf(db, 'quiet-1@example.org').id;

  // The connection idling on INBOX goes quiet and stays open, as one dropped somewhere on the way does.
  imap.stallAll();
  const asked = Date.now();
  const source = await engine.fetchSource('u1', id);
  assert.ok(source.equals(Buffer.from(raw.replace(/\r?\n/g, '\r\n'))));
  // Given up on after the silence, then read over a new connection after the one-second backoff.
  assert.ok(Date.now() - asked < 6_000, `took ${Date.now() - asked} ms`);
  assert.ok(log.some(l => l.startsWith('sam@example.com: disconnected (')), log.join('\n'));
  assert.equal(imap.conns.size, 1, 'the silent connection is closed');
  for (const w of WRITES) assert.ok(!imap.commands.includes(w), `sent ${w}`);
});

// ───────────── the routes ─────────────

const RICH = `From: Robin Vale <robin@example.org>
To: Sam Ortega <sam@example.com>
Subject: Invoice 42
Date: Tue, 02 Dec 2025 09:30:00 +1100
Message-ID: <rich-1@example.org>
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="outer"

--outer
Content-Type: multipart/related; boundary="rel"

--rel
Content-Type: text/html; charset=utf-8

<html><head><style>p { color: #333 }</style></head><body bgcolor="#ffffff"><p>Invoice attached.</p><img src="cid:logo@x"><img src="https://example.org/remote.png"><script>alert(1)</script></body></html>
--rel
Content-Type: image/png
Content-ID: <logo@x>
Content-Transfer-Encoding: base64

iVBORw0KGgo=
--rel--
--outer
Content-Type: application/pdf; name="Rechnung März.pdf"
Content-Disposition: attachment; filename*=UTF-8''Rechnung%20M%C3%A4rz.pdf
Content-Transfer-Encoding: base64

JVBERi0xLjQKJcfsj6IK
--outer
Content-Type: text/plain; charset=utf-8; name="notes.txt"
Content-Disposition: attachment; filename="notes.txt"

Twelve shelves, café delivery.
--outer
Content-Type: application/zip; name="photos.zip"
Content-Disposition: attachment; filename="photos.zip"
Content-Transfer-Encoding: base64

UEsDBAo=
--outer
Content-Type: image/jpeg; name="shelf.jpg"
Content-Disposition: attachment; filename="shelf.jpg"
Content-Transfer-Encoding: base64

/9j/4AAQ
--outer--
`;

test('the attachment and "view as sent" routes: types, headers, inline images, and JSON errors', async (t) => {
  fresh();
  imap.add('INBOX', RICH);
  imap.add('INBOX', eml({ id: 'plain-1@example.net', from: 'Jo Park <jo@example.net>', subject: 'Plain', date: new Date(), body: 'Just text.' }));
  const app = await makeApp();
  t.after(() => app.app.close());
  const { cookie, userId } = await owner(app);
  const { engine } = engineFor(t, app.db, userId, app.ctx.config.secretKey);
  app.ctx.engine = engine;
  await engine.start();
  await waitFor('the first sync', () => syncState(app.db) === 'ok');
  const rich = rowOf(app.db, 'rich-1@example.org').id;
  const plain = rowOf(app.db, 'plain-1@example.net').id;
  const get = (url: string) => call(app, cookie, 'GET', url);
  const fetches = () => imap.commands.filter(c => c === 'UID FETCH').length;

  // The stored message lists the four attachments in this order (the inline logo is not one of them).
  const view = (await get(`/api/threads/${(app.db.prepare('SELECT thread_id FROM messages WHERE id = ?').get(rich) as { thread_id: string }).thread_id}`)).json();
  assert.deepEqual(view.messages[0].attachments.map((a: { filename: string }) => a.filename), ['Rechnung März.pdf', 'notes.txt', 'photos.zip', 'shelf.jpg']);
  // The app links each one by whether its route below shows it in the browser or downloads it.
  assert.deepEqual(view.messages[0].attachments.map((a: { opens: boolean }) => a.opens), [true, true, false, true]);
  assert.deepEqual(view.attachments.map((a: { opens: boolean }) => a.opens), [true, true, false, true]);
  assert.equal(view.messages[0].hasHtml, true);

  const fetchesBefore = fetches();
  const pdf = await get(`/api/messages/${rich}/attachments/0`);
  assert.equal(pdf.statusCode, 200);
  assert.equal(pdf.headers['content-type'], 'application/pdf');
  assert.equal(pdf.headers['content-disposition'], `inline; filename="Rechnung M_rz.pdf"; filename*=UTF-8''Rechnung%20M%C3%A4rz.pdf`);
  assert.equal(pdf.headers['x-content-type-options'], 'nosniff');
  assert.equal(pdf.headers['content-security-policy'], undefined, 'a sandboxed PDF would not open in Chrome');
  assert.equal(pdf.rawPayload.toString('base64'), 'JVBERi0xLjQKJcfsj6IK');

  const text = await get(`/api/messages/${rich}/attachments/1`);
  assert.equal(text.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(text.headers['content-security-policy'], 'sandbox');
  assert.equal(text.headers['x-content-type-options'], 'nosniff');
  assert.equal(text.body, 'Twelve shelves, café delivery.');

  const zip = await get(`/api/messages/${rich}/attachments/2`);
  assert.equal(zip.headers['content-type'], 'application/octet-stream');
  assert.equal(zip.headers['content-disposition'], `attachment; filename="photos.zip"; filename*=UTF-8''photos.zip`);
  assert.equal(zip.headers['x-content-type-options'], 'nosniff');

  const jpeg = await get(`/api/messages/${rich}/attachments/3`);
  assert.equal(jpeg.headers['content-type'], 'image/jpeg');
  assert.equal(jpeg.headers['content-security-policy'], 'sandbox');

  const forced = await get(`/api/messages/${rich}/attachments/0?download=1`);
  assert.equal(forced.headers['content-type'], 'application/octet-stream');
  assert.match(String(forced.headers['content-disposition']), /^attachment; /);
  assert.equal(forced.rawPayload.toString('base64'), 'JVBERi0xLjQKJcfsj6IK');

  const missing = await get(`/api/messages/${rich}/attachments/4`);
  assert.equal(missing.statusCode, 404);
  assert.deepEqual(missing.json(), { error: 'This email has no attachment number 4.' });
  assert.equal((await get(`/api/messages/${rich}/attachments/x`)).statusCode, 400);

  const html = await get(`/api/messages/${rich}/html`);
  assert.equal(html.statusCode, 200);
  assert.equal(html.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(html.headers['content-security-policy'], AS_SENT_CSP);
  assert.equal(AS_SENT_CSP, "sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox; script-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'");
  assert.equal(html.headers['x-content-type-options'], 'nosniff');
  assert.equal(html.headers['referrer-policy'], 'no-referrer');
  assert.equal(html.headers['cache-control'], 'no-transform', 'Cloudflare leaves the addresses in it alone');
  assert.ok(html.body.startsWith(`<!doctype html>\n<html><head><meta charset="utf-8"><base target="_blank"><style>${AS_SENT_STYLE}</style></head><body>\n`), html.body);
  assert.match(AS_SENT_STYLE, /^:where\(body\)\{[^}]*font:14px\/1\.45 Arial/, 'mail-client defaults, under whatever the email sets');
  assert.ok(!/(^|\})[^:]/.test(AS_SENT_STYLE), 'every rule is in :where(), so the email\'s own styles always win');
  assert.ok(html.body.includes('<img src="data:image/png;base64,iVBORw0KGgo=">'), 'the inline logo comes with the page');
  assert.ok(!html.body.includes('cid:'));
  assert.ok(html.body.includes('<img src="https://example.org/remote.png">'), 'remote images load');
  assert.ok(html.body.includes('<body bgcolor="#ffffff">'), "the email's own document is kept for the browser to merge");
  // Its files and its page within a minute (thumbnails load together): one fetch from the mail server, not one each.
  assert.equal(fetches() - fetchesBefore, 1);

  const noHtml = await get(`/api/messages/${plain}/html`);
  assert.equal(noHtml.statusCode, 404);
  assert.deepEqual(noHtml.json(), { error: 'This email has no HTML version.' });

  // Not connected: a JSON sentence with 503 (for an email other than the one fetched last, which is kept a minute).
  await engine.stop();
  const offline = await get(`/api/messages/${rich}/html`);
  assert.equal(offline.statusCode, 503);
  assert.deepEqual(offline.json(), { error: "sam@example.com isn't connected right now, so this email can't be fetched from the mail server." });
  const offlineFile = await get(`/api/messages/${rich}/attachments/0`);
  assert.equal(offlineFile.statusCode, 503);

  // Signed out: refused.
  assert.equal((await app.app.inject({ method: 'GET', url: `/api/messages/${rich}/html` })).statusCode, 401);
});

// An invented delivery: the mail server's own results on top, folded, and an older header from further back (it could
// have been written by anyone) below the Received line.
const CHECKED = `Authentication-Results: mx.example.com;
 spf=pass (sender ok) smtp.mailfrom=robin@example.org;
 dkim=pass header.d=example.org header.s=s1;
 dkim=fail header.d=lists.example.net;
 dmarc=pass (p=REJECT) header.from=example.org
Received: from mail.example.org by mx.example.com; Tue, 02 Dec 2025 09:30:01 +1100
Authentication-Results: elsewhere.example; spf=fail smtp.mailfrom=robin@example.org
From: Robin Vale <robin@example.org>
To: Sam Ortega <sam@example.com>
Subject: Shelves <b>now</b>
Date: Tue, 02 Dec 2025 09:30:00 +1100
Message-ID: <checked-1@example.org>
Content-Type: text/plain; charset=utf-8

Twelve shelves & a café.
`;

test('an email\'s original: its source under the SPF, DKIM and DMARC results of its topmost Authentication-Results header', async (t) => {
  fresh();
  imap.add('INBOX', CHECKED);
  imap.add('INBOX', eml({ id: 'unchecked-1@example.net', from: 'Jo Park <jo@example.net>', subject: 'Plain', date: new Date(), body: 'Just text.' }));
  const app = await makeApp();
  t.after(() => app.app.close());
  const { cookie, userId } = await owner(app);
  const { engine } = engineFor(t, app.db, userId, app.ctx.config.secretKey);
  app.ctx.engine = engine;
  await engine.start();
  await waitFor('the first sync', () => syncState(app.db) === 'ok');
  const get = (url: string) => call(app, cookie, 'GET', url);

  const source = Buffer.from(CHECKED.replace(/\r?\n/g, '\r\n'));
  assert.deepEqual(authResults(source), {
    checkedBy: 'mx.example.com',
    checks: [
      { method: 'SPF', result: 'pass', about: 'robin@example.org' },
      { method: 'DKIM', result: 'pass', about: 'example.org' },
      { method: 'DKIM', result: 'fail', about: 'lists.example.net' },
      { method: 'DMARC', result: 'pass', about: 'example.org' },
    ],
  });

  const page = await get(`/api/messages/${rowOf(app.db, 'checked-1@example.org').id}/original`);
  assert.equal(page.statusCode, 200);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(page.headers['content-security-policy'], AS_SENT_CSP);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['cache-control'], 'no-transform');
  assert.ok(page.body.includes('<tr><th>SPF</th><td><b>PASS</b> robin@example.org</td></tr>'), page.body);
  assert.ok(page.body.includes('<tr><th>DKIM</th><td><b>FAIL</b> lists.example.net</td></tr>'));
  assert.ok(page.body.includes('<tr><th>checked by</th><td>mx.example.com</td></tr>'));
  assert.ok(!page.body.includes('elsewhere.example</td>'), 'only the topmost header is read');
  // Every byte, escaped: the subject's tags are text, not markup.
  assert.ok(page.body.includes('Subject: Shelves &lt;b&gt;now&lt;/b&gt;\r\n'));
  assert.ok(page.body.includes('Twelve shelves &amp; a café.'));

  const unchecked = await get(`/api/messages/${rowOf(app.db, 'unchecked-1@example.net').id}/original`);
  assert.equal(unchecked.statusCode, 200);
  assert.ok(unchecked.body.includes('<p>Its mail server recorded no SPF, DKIM or DMARC results for this email.</p>'));
  assert.ok(!unchecked.body.includes('<table>'));

  assert.equal((await get('/api/messages/nope/original')).statusCode, 404);
  assert.equal((await app.app.inject({ method: 'GET', url: `/api/messages/${rowOf(app.db, 'checked-1@example.org').id}/original` })).statusCode, 401);
});
