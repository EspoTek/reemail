// Sending replies, forwards and new email, against a local SMTP server on 127.0.0.1 only. Nothing here reaches a real address.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import { openMemoryDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { encryptSecret } from '../src/crypto.ts';
import type { Config } from '../src/config.ts';
import type { MailEngine, MailEngineEvents, QuotingDraft } from '../src/types.ts';
import MailComposer from 'nodemailer/lib/mail-composer';
import { forward, recipients, sendReply } from '../src/mail/send.ts';
import { plainLinks } from '../src/mail/format.ts';
import { activeThreads } from '../src/state/views.ts';
import type { SendContext } from '../src/mail/send.ts';
import { createMailEngineWith } from '../src/mail/index.ts';
import { ensureSentCopy } from '../src/mail/sync.ts';
import type { SentFolder } from '../src/mail/sync.ts';

const KEY = randomBytes(32);
const TEST_PASSWORD = 'local-test-password';
interface Received { from: string; to: string[]; raw: Buffer }
const received: Received[] = [];
let server: SMTPServer;
let port: number;

before(async () => {
  server = new SMTPServer({
    logger: false,
    authMethods: ['PLAIN', 'LOGIN'],
    onAuth(auth, _session, cb) {
      if (auth.username === 'sam' && auth.password === TEST_PASSWORD) cb(null, { user: 'sam' });
      else cb(Object.assign(new Error('535 5.7.8 Authentication credentials invalid'), { responseCode: 535 }));
    },
    onRcptTo(address, _session, cb) {
      if (address.address.startsWith('refuse')) cb(Object.assign(new Error('Mailbox unavailable: no such user here'), { responseCode: 550 }));
      else cb();
    },
    onData(stream, session, cb) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        const from = session.envelope.mailFrom;
        received.push({ from: from === false ? '' : from.address, to: session.envelope.rcptTo.map(r => r.address), raw: Buffer.concat(chunks) });
        cb();
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  port = (server.server.address() as AddressInfo).port;
});

after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

interface Calls { threads: [string, string[]][] }

// Robin's email m1 as the mail server has it: a whole HTML document with a style sheet, a background on its body, an
// inline logo, a link and a PDF attached.
const LOGO = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const ROBIN_HTML = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Order</title><style>.note{color:#555}</style></head>' +
  '<body style="background:#f4f4f4"><p class="note">Thursday?</p><p><img src="cid:logo@example.org" alt="Robin\'s shop"></p>' +
  '<p><a href="https://shop.example/o/42">Track it</a></p></body></html>';
// Monday 30 November 2026, 09:41 in Paris.
const ROBIN_DATE = Date.UTC(2026, 10, 30, 8, 41);
let robinSource: Buffer;
before(async () => {
  robinSource = await new MailComposer({
    from: { name: 'Robin Vale', address: 'robin@example.org' }, to: { name: 'Sam Ortega', address: 'sam@example.com' }, subject: 'Shelf order',
    messageId: '<q1@example.org>', date: new Date(ROBIN_DATE), html: ROBIN_HTML,
    attachments: [
      { filename: 'logo.png', content: LOGO, contentType: 'image/png', cid: 'logo@example.org' },
      { filename: 'order.pdf', content: Buffer.from('ORDER'), contentType: 'application/pdf' },
    ],
  }).compile().build();
});

function setup(smtpPassword = TEST_PASSWORD): { db: DB; engine: MailEngine; calls: Calls; ctx: SendContext; fetched: string[] } {
  const db = openMemoryDb();
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'sam@example.com', 'Sam', 'x', 0)").run();
  db.prepare(`INSERT INTO mail_accounts (id, user_id, email, name, position, imap_host, imap_port, imap_tls, imap_username, imap_password_enc,
                smtp_host, smtp_port, smtp_tls, smtp_username, smtp_password_enc, created_at, sync_state)
              VALUES ('a1', 'u1', 'sam@example.com', 'Sam Ortega', 0, '127.0.0.1', 1, 'tls', 'sam', ?, '127.0.0.1', ?, 'starttls', 'sam', ?, 0, 'ok')`)
    .run(encryptSecret(KEY, TEST_PASSWORD), port, encryptSecret(KEY, smtpPassword));
  db.prepare(`INSERT INTO threads (id, user_id, account_id, subject, from_name, from_email, date, snippet, status, unread, created_at, updated_at)
              VALUES ('t1', 'u1', 'a1', 'Shelf order', 'Robin Vale', 'robin@example.org', 1000, 'Thursday?', 'inbox', 1, 0, 0)`).run();
  const addMessage = (id: string, messageId: string, from: string, replyTo: string | null, date: number, references: string[]) =>
    db.prepare(`INSERT INTO messages (id, account_id, thread_id, folder_path, uidvalidity, uid, message_id, in_reply_to, references_json, subject,
                  from_name, from_email, to_json, cc_json, reply_to_json, date, body_text, snippet, attachments_json, mine, created_at)
                VALUES (?, 'a1', 't1', 'INBOX', 1, ?, ?, NULL, ?, 'Shelf order', 'Robin Vale', ?, '[]', '[]', ?, ?, 'Thursday?', 'Thursday?', '[]', 0, 0)`)
      .run(id, date, messageId, JSON.stringify(references), from, replyTo, date);
  addMessage('m0', 'r0@example.org', 'robin@example.org', null, 500, []);
  addMessage('m1', 'q1@example.org', 'robin@example.org', JSON.stringify([{ name: 'Robin Desk', email: 'desk@example.org' }]), 1000, ['r0@example.org']);
  db.prepare("UPDATE messages SET date = ?, to_json = ? WHERE id = 'm1'").run(ROBIN_DATE, JSON.stringify([{ name: 'Sam Ortega', email: 'sam@example.com' }]));
  const calls: Calls = { threads: [] };
  const events: MailEngineEvents = {
    threadsChanged: (userId, ids) => { calls.threads.push([userId, ids]); },
    arrival: () => { throw new Error('no arrivals expected'); },
    accountChanged: () => { throw new Error('no account changes expected'); },
  };
  const config: Config = { dataDir: '/nonexistent', secretKey: KEY, host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1' };
  // The local test server uses smtp-server's built-in self-signed certificate.
  const engine = createMailEngineWith({ db, config, events }, { tls: { rejectUnauthorized: false }, sentCopyDelayMs: 10_000, imapSilenceMs: 60_000, log: () => {} });
  // Replies and forwards fetch the original from the mail server; here it is m1's source, whichever is asked for.
  const fetched: string[] = [];
  const ctx: SendContext = {
    db, secretKey: KEY, tls: { rejectUnauthorized: false }, sentCopyDelayMs: 10_000,
    fetchSource: async (userId, messageId) => { fetched.push(`${userId}/${messageId}`); return robinSource; },
  };
  return { db, engine, calls, ctx, fetched };
}

const ROBIN_DESK = { name: 'Robin Desk', email: 'desk@example.org' };
const draft = (html: string, extra: Partial<QuotingDraft> = {}): QuotingDraft =>
  ({ html, to: [ROBIN_DESK], cc: [], attachments: [], timeZone: 'Europe/Paris', ...extra });
const statusIs = (code: number) => (err: Error & { statusCode?: number }) => err.statusCode === code;

test('recipients: Reply-To wins over From, and reply all adds everyone else except your own addresses', () => {
  const { db } = setup();
  db.prepare("INSERT INTO mail_accounts (id, user_id, email, name, position, imap_host, imap_port, imap_tls, imap_username, imap_password_enc, smtp_host, smtp_port, smtp_tls, smtp_username, smtp_password_enc, created_at, sync_state) VALUES ('a2', 'u1', 'other@example.com', 'Sam', 1, 'x', 1, 'tls', 'x', 'x', 'x', 1, 'tls', 'x', 'x', 0, 'ok')").run();
  db.prepare("UPDATE messages SET to_json = ?, cc_json = ? WHERE id = 'm1'").run(
    JSON.stringify([{ name: 'Sam Ortega', email: 'SAM@example.com' }, { name: 'Jo Park', email: 'jo@example.net' }]),
    JSON.stringify([{ name: 'Robin Desk', email: 'desk@example.org' }, { name: 'Sam', email: 'other@example.com' }, { name: 'Lee', email: 'lee@example.net' }, { name: 'Jo', email: 'JO@example.net' }]));
  const r = recipients(db, 'u1', 't1');
  assert.deepEqual(r.account, { email: 'sam@example.com', name: 'Sam Ortega' });
  assert.deepEqual(r.reply, { to: [ROBIN_DESK], cc: [] });
  assert.deepEqual(r.all, { to: [ROBIN_DESK], cc: [{ name: 'Jo Park', email: 'jo@example.net' }, { name: 'Lee', email: 'lee@example.net' }] });
  // Without Reply-To the sender is answered; with no sender address there is nobody to answer.
  db.prepare("UPDATE messages SET reply_to_json = NULL WHERE id = 'm1'").run();
  assert.deepEqual(recipients(db, 'u1', 't1').reply.to, [{ name: 'Robin Vale', email: 'robin@example.org' }]);
  db.prepare("UPDATE messages SET from_email = '', from_name = '' WHERE id = 'm1'").run();
  assert.deepEqual(recipients(db, 'u1', 't1').reply.to, []);
  assert.throws(() => recipients(db, 'u2', 't1'), (err: Error & { statusCode?: number }) => err.statusCode === 404);
});

test('recipients: in a thread holding only your own mail, a reply goes to the people your latest email went to', () => {
  const { db } = setup();
  db.prepare("UPDATE messages SET mine = 1, from_email = 'sam@example.com', to_json = ?, cc_json = ? WHERE id = 'm1'").run(
    JSON.stringify([{ name: 'Jo Park', email: 'jo@example.net' }, { name: 'Sam', email: 'sam@example.com' }]),
    JSON.stringify([{ name: 'Lee', email: 'lee@example.net' }]));
  db.prepare("UPDATE messages SET mine = 1 WHERE id = 'm0'").run();
  const r = recipients(db, 'u1', 't1');
  assert.deepEqual(r.reply, { to: [{ name: 'Jo Park', email: 'jo@example.net' }], cc: [] });
  assert.deepEqual(r.all, { to: [{ name: 'Jo Park', email: 'jo@example.net' }], cc: [{ name: 'Lee', email: 'lee@example.net' }] });
});

test('sendReply sends a proper reply over STARTTLS, to and cc as drafted, and stores it in the thread', async () => {
  const { db, ctx, fetched } = setup();
  received.length = 0;
  const text = 'Thursday is perfect — see you at 10.\nSam';
  const htmlInput = 'Thursday is perfect — see you at 10.<div>Sam</div>';
  const { view } = await sendReply(ctx, 'u1', 't1', draft(htmlInput, { cc: [{ name: 'Jo Park', email: 'jo@example.net' }] }));
  assert.deepEqual(fetched, ['u1/m1'], 'the email it answers is fetched to be quoted');

  assert.equal(received.length, 1);
  const got = received[0]!;
  assert.equal(got.from, 'sam@example.com');
  assert.deepEqual(got.to, ['desk@example.org', 'jo@example.net']);
  const mail = await simpleParser(got.raw, { keepCidLinks: true });
  assert.deepEqual(mail.from?.value.map(a => [a.name, a.address]), [['Sam Ortega', 'sam@example.com']]);
  assert.ok(mail.to && !Array.isArray(mail.to) && mail.cc && !Array.isArray(mail.cc));
  assert.deepEqual(mail.to.value.map(a => [a.name, a.address]), [['Robin Desk', 'desk@example.org']]);
  assert.deepEqual(mail.cc.value.map(a => [a.name, a.address]), [['Jo Park', 'jo@example.net']]);
  assert.equal(mail.subject, 'Re: Shelf order');
  assert.equal(mail.inReplyTo, '<q1@example.org>');
  assert.deepEqual(mail.references, ['<r0@example.org>', '<q1@example.org>']);
  assert.match(mail.messageId ?? '', /^<[0-9a-f-]{36}@example\.com>$/);
  // As Gmail sends it: HTML and the same text as plain text, the inline logo of the quoted email with its HTML.
  const contentType = mail.headers.get('content-type') as { value: string; params: Record<string, string> };
  assert.equal(contentType.value, 'multipart/alternative');
  assert.equal(mail.text, `${text}\n\nOn Mon, 30 Nov 2026 at 09:41, Robin Vale <robin@example.org> wrote:\n\n> Thursday?\n>\n> Track it <https://shop.example/o/42>\n`);
  const quote = '<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">';
  assert.equal(mail.html,
    '<div dir="ltr">Thursday is perfect — see you at 10.<div>Sam</div></div><br>' +
    '<div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">On Mon, 30 Nov 2026 at 09:41, Robin Vale &lt;<a href="mailto:robin@example.org">robin@example.org</a>&gt; wrote:<br></div>' +
    `${quote}<style>.note{color:#555}</style><div style="background:#f4f4f4"><p class="note">Thursday?</p><p><img src="cid:logo@example.org" alt="Robin's shop"></p>` +
    '<p><a href="https://shop.example/o/42">Track it</a></p></div></blockquote></div>');
  // The logo goes with the quote; the original's PDF does not (a reply does not pass on attachments).
  assert.deepEqual(mail.attachments.map(a => [a.filename, a.contentType, a.cid, a.contentDisposition, a.related, a.content.equals(LOGO)]),
    [['logo.png', 'image/png', 'logo@example.org', 'inline', true, true]]);

  // reemail keeps only what was written, as it does for a reply it reads (the quote is cut), and lists no attachment.
  const stored = { ...db.prepare('SELECT * FROM messages WHERE id = ?').get(view.id) };
  assert.equal(stored.message_id, mail.messageId!.slice(1, -1));
  assert.deepEqual([stored.mine, stored.folder_path, stored.uid, stored.thread_id, stored.body_text, stored.problem, stored.has_html, stored.attachments_json],
    [1, '', 0, 't1', text, null, 1, '[]']);
  assert.deepEqual(JSON.parse(stored.references_json as string), ['r0@example.org', 'q1@example.org']);
  assert.deepEqual(JSON.parse(stored.cc_json as string), [{ name: 'Jo Park', email: 'jo@example.net' }]);
  assert.deepEqual(view.to, [ROBIN_DESK]);
  assert.deepEqual([view.mine, view.body, view.problem, view.hasHtml, view.attachments], [true, text, null, true, []]);

  const t = { ...db.prepare("SELECT * FROM threads WHERE id = 't1'").get() };
  assert.equal(t.date, view.date);
  assert.deepEqual([t.from_email, t.snippet, t.status, t.unread], ['robin@example.org', 'Thursday?', 'inbox', 1]);

  // The exact bytes that went out are queued for Sent.
  const copy = db.prepare('SELECT message_id, raw, due_at FROM sent_copies').all() as { message_id: string; raw: Uint8Array; due_at: number }[];
  assert.equal(copy.length, 1);
  assert.equal(copy[0]!.message_id, stored.message_id);
  assert.ok(Buffer.from(copy[0]!.raw).equals(got.raw), 'the queued copy is the message the SMTP server received');
  assert.equal(copy[0]!.due_at, view.date + 10_000);
});

test('attachments: uploads go out with the email, are listed on it, and are deleted once sent', async () => {
  const { db, ctx } = setup();
  received.length = 0;
  const pdf = Buffer.from('%PDF-1.4 not really a pdf');
  db.prepare("INSERT INTO uploads (id, user_id, name, content_type, size, data, created_at) VALUES ('up1', 'u1', 'quote.pdf', 'application/pdf', ?, ?, 0)").run(pdf.length, pdf);
  db.prepare("INSERT INTO uploads (id, user_id, name, content_type, size, data, created_at) VALUES ('up2', 'u1', 'notes.txt', 'text/plain', 5, ?, 0)").run(Buffer.from('notes'));
  const { view } = await sendReply(ctx, 'u1', 't1', draft('Both attached.', { attachments: ['up2', 'up1'] }));
  const mail = await simpleParser(received[0]!.raw);
  assert.deepEqual(mail.attachments.filter(a => !a.related).map(a => [a.filename, a.contentType, a.content.toString()]), [['notes.txt', 'text/plain', 'notes'], ['quote.pdf', 'application/pdf', pdf.toString()]]);
  assert.deepEqual(view.attachments, [{ filename: 'notes.txt', contentType: 'text/plain', size: 5, opens: true }, { filename: 'quote.pdf', contentType: 'application/pdf', size: pdf.length, opens: true }]);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM uploads').get() as { n: number }).n, 0);
});

test('attachments: someone else\'s or a missing upload is refused, and so is more than 18 MB, before anything is sent', async () => {
  const { db, ctx, fetched } = setup();
  received.length = 0;
  db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u2', 'jo@example.com', 'Jo', 'x', 0)").run();
  db.prepare("INSERT INTO uploads (id, user_id, name, content_type, size, data, created_at) VALUES ('theirs', 'u2', 'x.txt', 'text/plain', 1, ?, 0)").run(Buffer.from('x'));
  await assert.rejects(sendReply(ctx, 'u1', 't1', draft('hi', { attachments: ['theirs'] })), (err: Error & { statusCode?: number }) => err.statusCode === 404);
  assert.deepEqual(fetched, [], 'a missing upload is found before the mail server is asked for anything');
  const big = Buffer.alloc(10 * 1024 * 1024, 1);
  for (const id of ['b1', 'b2']) db.prepare("INSERT INTO uploads (id, user_id, name, content_type, size, data, created_at) VALUES (?, 'u1', 'big.bin', 'application/octet-stream', ?, ?, 0)").run(id, big.length, big);
  await assert.rejects(sendReply(ctx, 'u1', 't1', draft('hi', { attachments: ['b1', 'b2'] })), (err: Error & { statusCode?: number }) => {
    assert.equal(err.statusCode, 413);
    assert.match(err.message, /20\.0 MB, more than the 18 MB/);
    return true;
  });
  assert.equal(received.length, 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM uploads WHERE user_id = 'u1'").get() as { n: number }).n, 2, 'nothing sent, so the uploads stay');
});

test('a reply needs someone to go to and some content (text or an image)', async () => {
  const { ctx } = setup();
  await assert.rejects(sendReply(ctx, 'u1', 't1', draft('hi', { to: [] })), (err: Error & { statusCode?: number }) => err.statusCode === 400);
  await assert.rejects(sendReply(ctx, 'u1', 't1', draft('  \n ')), (err: Error & { statusCode?: number }) => err.statusCode === 400);
  await assert.rejects(sendReply(ctx, 'u1', 't1', draft('<div><br></div>')), (err: Error & { statusCode?: number }) => err.statusCode === 400);
});

test('rich formatting and pasted inline images: formatted HTML goes out with cid: parts and matching plain text', async () => {
  const { db, ctx, fetched } = setup();
  received.length = 0;
  const shot = Buffer.from('89504e470d0a1a0a0000000d4948445201020304', 'hex');
  db.prepare("INSERT INTO uploads (id, user_id, name, content_type, size, data, created_at) VALUES ('img1', 'u1', 'screen.png', 'image/png', ?, ?, 0)").run(shot.length, shot);
  const { view } = await sendReply(ctx, 'u1', 't1', draft(
    '<span style="font-family:Georgia, serif;color:#c0392b"><b>Look at this:</b></span>' +
    '<div><img src="/api/uploads/img1" alt="Screenshot" style="max-width:100%"></div>' +
    '<div>See <a href="https://example.com/doc">the doc</a></div>',
  ));
  assert.equal(received.length, 1);
  const mail = await simpleParser(received[0]!.raw, { keepCidLinks: true });
  assert.match(mail.html || '', /^<div dir="ltr"><span style="font-family:Georgia, serif;color:#c0392b"><b>Look at this:<\/b><\/span><div><img src="cid:inline-[0-9a-f-]+@example\.com" alt="Screenshot" style="max-width:100%"><\/div><div>See <a href="https:\/\/example\.com\/doc">the doc<\/a><\/div><\/div><br>/);
  assert.match(mail.text || '', /^Look at this:\n\nSee the doc <https:\/\/example\.com\/doc>\n\nOn Mon, 30 Nov 2026 at 09:41/);
  // Inline image is sent as a related part (alongside the quoted logo), NOT listed as a file attachment, and deleted from uploads.
  const sentImg = mail.attachments.find(a => a.filename === 'screen.png');
  assert.ok(sentImg && sentImg.related === true && sentImg.contentDisposition === 'inline' && sentImg.content.equals(shot));
  assert.deepEqual(view.attachments, []);
  assert.equal(view.body, 'Look at this:\n\nSee \uE000the doc\uE001https://example.com/doc\uE002');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM uploads').get() as { n: number }).n, 0);

  // An image-only reply (no words) is valid too.
  db.prepare("INSERT INTO uploads (id, user_id, name, content_type, size, data, created_at) VALUES ('img2', 'u1', 'only.png', 'image/png', ?, ?, 0)").run(shot.length, shot);
  const imgOnly = await sendReply(ctx, 'u1', 't1', draft('<img src="/api/uploads/img2">'));
  assert.equal(imgOnly.view.body, '');
  assert.equal(received.length, 2);

  // Missing or non-image inline upload is refused before fetching from IMAP or sending.
  fetched.length = 0;
  db.prepare("INSERT INTO uploads (id, user_id, name, content_type, size, data, created_at) VALUES ('pdf1', 'u1', 'x.pdf', 'application/pdf', 4, ?, 0)").run(Buffer.from('%PDF'));
  await assert.rejects(sendReply(ctx, 'u1', 't1', draft('<img src="/api/uploads/missing">')), statusIs(404));
  await assert.rejects(sendReply(ctx, 'u1', 't1', draft('<img src="/api/uploads/pdf1">')), statusIs(400));
  assert.deepEqual(fetched, []);
});

test('compose: a new email starts its own thread, filed as Done when it went only to others', async () => {
  const { db, engine, calls } = setup();
  received.length = 0;
  const { threadId, message } = await engine.compose('u1', 'a1', '  Delivery on Friday ', draft('Can you take the delivery?', { to: [{ name: 'Jo Park', email: 'jo@example.net' }] }));
  const mail = await simpleParser(received[0]!.raw);
  assert.equal(mail.subject, 'Delivery on Friday');
  assert.equal(mail.inReplyTo, undefined);
  assert.equal(mail.references, undefined);
  assert.deepEqual(received[0]!.to, ['jo@example.net']);
  const t = { ...db.prepare('SELECT * FROM threads WHERE id = ?').get(threadId) };
  assert.deepEqual([t.user_id, t.account_id, t.status, t.unread, t.subject, t.from_email], ['u1', 'a1', 'done', 0, 'Delivery on Friday', 'jo@example.net']);
  const stored = { ...db.prepare('SELECT * FROM messages WHERE id = ?').get(message.id) };
  assert.deepEqual([stored.thread_id, stored.mine, stored.uid], [threadId, 1, 0]);
  assert.deepEqual(calls.threads, [['u1', [threadId]]]);
  assert.ok(!activeThreads(db, 'u1').some((x) => x.id === threadId));

  // To yourself (Cc counts, any case): mail to sort.
  const note = await engine.compose('u1', 'a1', 'Call the bank', draft('Before Friday', { to: [{ name: 'Jo Park', email: 'jo@example.net' }], cc: [{ name: '', email: 'SAM@example.com' }] }));
  assert.equal((db.prepare('SELECT status FROM threads WHERE id = ?').get(note.threadId) as { status: string }).status, 'inbox');
  assert.ok(activeThreads(db, 'u1').some((x) => x.id === note.threadId));
  await assert.rejects(engine.compose('u2', 'a1', 'x', draft('hi')), (err: Error & { statusCode?: number }) => err.statusCode === 404);
});

test('forward: the text, then the original email as written and as it looked, with its attachments; stored in the same thread', async () => {
  const { db } = setup();
  received.length = 0;
  const original = await new MailComposer({
    from: { name: 'Robin Vale', address: 'robin@example.org' }, to: 'sam@example.com', subject: 'Shelf order', messageId: '<q1@example.org>',
    date: new Date(1000),
    html: '<html><head><style>p{margin:0}</style></head><body bgcolor="#eeeeee"><p>Order attached.</p><p>On Mon, Jo wrote:</p><blockquote>earlier</blockquote>' +
      '<p><a href="https://shop.example/o/42">Track it</a> <img src="cid:logo@example.org"></p></body></html>',
    attachments: [
      { filename: 'order.pdf', content: Buffer.from('ORDER'), contentType: 'application/pdf' },
      { filename: 'logo.png', content: LOGO, contentType: 'image/png', cid: 'logo@example.org' },
    ],
  }).compile().build();
  const fetched: string[] = [];
  const ctx: SendContext = {
    db, secretKey: KEY, tls: { rejectUnauthorized: false }, sentCopyDelayMs: 10_000,
    fetchSource: async (userId, messageId) => { fetched.push(`${userId}/${messageId}`); return original; },
  };
  const sentFwd = await forward(ctx, 'u1', 't1', draft('FYI, see below.', { to: [{ name: 'Jo Park', email: 'jo@example.net' }] }));
  assert.deepEqual(fetched, ['u1/m1']);
  const mail = await simpleParser(received[0]!.raw, { keepCidLinks: true });
  assert.equal(mail.subject, 'Fwd: Shelf order');
  assert.equal(mail.inReplyTo, undefined);
  assert.deepEqual(mail.references, ['<r0@example.org>', '<q1@example.org>']);
  const text = mail.text ?? '';
  // The thread's copy of m1 (its date and people) names it, the date in the writer's time zone as Gmail writes it.
  assert.match(text, /^FYI, see below\.\n\n---------- Forwarded message ---------\nFrom: Robin Vale <robin@example\.org>\nDate: Mon, 30 Nov 2026 at 09:41\nSubject: Shelf order\nTo: Sam Ortega <sam@example\.com>\n\n/);
  assert.match(text, /Order attached\./);
  assert.match(text, /earlier/, 'nothing of the original is cut');
  assert.match(text, /Track it <https:\/\/shop\.example\/o\/42>/);
  assert.doesNotMatch(text, /[-]/);
  const html = mail.html || '';
  assert.ok(html.startsWith('<div dir="ltr">FYI, see below.</div><br><div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">' +
    '---------- Forwarded message ---------<br>' +
    'From: <b class="gmail_sendername" dir="auto">Robin Vale</b> <span dir="auto">&lt;<a href="mailto:robin@example.org">robin@example.org</a>&gt;</span><br>' +
    'Date: Mon, 30 Nov 2026 at 09:41<br>Subject: Shelf order<br>' +
    'To: Sam Ortega &lt;<a href="mailto:sam@example.com">sam@example.com</a>&gt;<br></div><br><br>' +
    '<style>p{margin:0}</style><div bgcolor="#eeeeee"><p>Order attached.</p><p>On Mon, Jo wrote:</p><blockquote>earlier</blockquote>'), html);
  assert.ok(html.endsWith('<img src="cid:logo@example.org"></p></div></div>'), html);
  assert.doesNotMatch(html, /<\/?(html|head|body)\b/i);
  // The PDF as an attachment, the logo with the HTML that shows it; only the PDF is listed on the stored forward.
  assert.deepEqual(mail.attachments.map(a => [a.filename, a.content.toString('hex'), a.cid ?? null, a.related ?? false]),
    [['logo.png', LOGO.toString('hex'), 'logo@example.org', true], ['order.pdf', Buffer.from('ORDER').toString('hex'), null, false]]);
  assert.deepEqual(sentFwd.view.attachments.map(a => a.filename), ['order.pdf']);
  assert.equal(sentFwd.threadId, 't1');
  const stored = { ...db.prepare('SELECT thread_id, body_text, has_html FROM messages WHERE id = ?').get(sentFwd.view.id) };
  assert.equal(stored.thread_id, 't1');
  assert.equal(stored.has_html, 1);
  assert.match(stored.body_text as string, /^FYI, see below\.\n\n---------- Forwarded message ---------\n[\s\S]*Order attached\./, 'a forward is stored with what it forwards');
});

test('a reply to a plain-text email quotes it line by line, its links as links', async () => {
  const { db } = setup();
  received.length = 0;
  db.prepare("UPDATE messages SET from_name = 'robin', to_json = '[]' WHERE id = 'm1'").run();
  const plain = await new MailComposer({
    from: 'robin@example.org', to: 'sam@example.com', subject: 'Shelf order', messageId: '<q1@example.org>',
    text: 'Thursday?\n\nThe list: https://shop.example/l?a=1&b=2.',
  }).compile().build();
  const ctx: SendContext = { db, secretKey: KEY, tls: { rejectUnauthorized: false }, sentCopyDelayMs: 10_000, fetchSource: async () => plain };
  await sendReply(ctx, 'u1', 't1', draft('Yes.', { timeZone: 'America/New_York' }));
  const mail = await simpleParser(received[0]!.raw);
  // No display name of its own: the address alone. 08:41 UTC is 03:41 in New York.
  assert.equal(mail.text, 'Yes.\n\nOn Mon, 30 Nov 2026 at 03:41, robin@example.org wrote:\n\n> Thursday?\n>\n> The list: https://shop.example/l?a=1&b=2.\n');
  assert.ok((mail.html || '').endsWith('On Mon, 30 Nov 2026 at 03:41, <a href="mailto:robin@example.org">robin@example.org</a> wrote:<br></div>' +
    '<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">' +
    'Thursday?<br>\n<br>\nThe list: <a href="https://shop.example/l?a=1&amp;b=2">https://shop.example/l?a=1&amp;b=2</a>.</blockquote></div>'), mail.html || '');
  assert.equal(mail.attachments.length, 0);
});

test('a reply or forward with a time zone that does not exist is refused before anything is fetched or sent', async () => {
  const { ctx, fetched } = setup();
  received.length = 0;
  await assert.rejects(sendReply(ctx, 'u1', 't1', draft('hi', { timeZone: 'Mars/Olympus_Mons' })), (err: Error & { statusCode?: number }) => {
    assert.equal(err.statusCode, 400);
    assert.equal(err.message, 'Mars/Olympus_Mons is not a time zone.');
    return true;
  });
  await assert.rejects(forward(ctx, 'u1', 't1', draft('hi', { timeZone: '' })), statusIs(400));
  assert.deepEqual(fetched, []);
  assert.equal(received.length, 0);
});

test('plainLinks writes link markers as text <url>', () => {
  assert.equal(plainLinks('See the orderhttps://x.example/1 and https://y.examplehttps://y.example.'),
    'See the order <https://x.example/1> and https://y.example.');
});

test('an SMTP refusal throws with the server\'s words and stores nothing', async () => {
  const { db, ctx } = setup();
  db.prepare("INSERT INTO uploads (id, user_id, name, content_type, size, data, created_at) VALUES ('up1', 'u1', 'a.txt', 'text/plain', 1, ?, 0)").run(Buffer.from('a'));
  await assert.rejects(sendReply(ctx, 'u1', 't1', draft('hello', { to: [{ name: '', email: 'refuse@example.org' }], attachments: ['up1'] })), (err: Error & { statusCode?: number }) => {
    assert.equal(err.statusCode, 502);
    assert.match(err.message, /^Your reply was not sent\./);
    assert.match(err.message, /no such user here/);
    return true;
  });
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n, 2);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM sent_copies').get() as { n: number }).n, 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM uploads').get() as { n: number }).n, 1, 'the attachment stays for another try');
});

test('a reply when the account is not connected says so, and sends nothing', async () => {
  const { engine } = setup();
  received.length = 0;
  // The engine has no connection to the mail server here, so the email to quote cannot be fetched.
  await assert.rejects(engine.sendReply('u1', 't1', draft('hello')), (err: Error & { statusCode?: number }) => {
    assert.equal(err.statusCode, 503);
    assert.match(err.message, /^sam@example\.com isn't connected right now/);
    return true;
  });
  assert.equal(received.length, 0);
});

test('a wrong SMTP password is reported as such', async () => {
  const { ctx } = setup('not-the-password');
  await assert.rejects(sendReply(ctx, 'u1', 't1', draft('hello')), /did not accept the username or password/);
});

test('someone else\'s thread is not found', async () => {
  const { ctx } = setup();
  await assert.rejects(sendReply(ctx, 'u2', 't1', draft('hello')), (err: Error & { statusCode?: number }) => err.statusCode === 404);
});

test('testConnection: a working SMTP login, and an IMAP port nobody answers on', async () => {
  const { engine } = setup();
  const result = await engine.testConnection({
    email: 'sam@example.com', name: 'Sam',
    imap: { host: '127.0.0.1', port: 1, tls: 'tls', username: 'sam', password: TEST_PASSWORD },
    smtp: { host: '127.0.0.1', port, tls: 'starttls', username: 'sam', password: TEST_PASSWORD },
  });
  assert.deepEqual(result.smtp, { ok: true });
  assert.equal(result.imap.ok, false);
  assert.match(result.imap.ok ? '' : result.imap.error, /refused the connection on port 1/);
});

test('ensureSentCopy appends the exact message only when Sent does not have it', async () => {
  const appended: Buffer[] = [];
  const folder = (present: boolean): SentFolder => ({
    has: async id => { assert.equal(id, 'x1@example.com'); return present; },
    append: async raw => { appended.push(raw); },
  });
  const raw = Buffer.from('Message-ID: <x1@example.com>\r\n\r\nhi\r\n');
  assert.equal(await ensureSentCopy(folder(true), 'x1@example.com', raw), 'found');
  assert.equal(appended.length, 0);
  assert.equal(await ensureSentCopy(folder(false), 'x1@example.com', raw), 'appended');
  assert.deepEqual(appended, [raw]);
});
