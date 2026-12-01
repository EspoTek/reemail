// Parsing: body text, links, invisible padding, quote stripping, addresses, ids, attachments, mail that can't be read,
// and parseFull. Every person and address here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BODY_CAP_BYTES, capText, makeSnippet, parseFull, parseMessage, readMessage, stripQuoted } from '../src/mail/parse.ts';
import { hasReplyPrefix, normaliseSubject, replySubject } from '../src/mail/subject.ts';

const eml = (s: string) => Buffer.from(s.replace(/^\n/, '').replace(/\r?\n/g, '\r\n'));
/** A link as the body text writes it. */
const link = (text: string, url: string) => `\uE000${text}\uE001${url}\uE002`;
const MARKER = /[\uE000-\uE002]/;

const PLAIN_REPLY = eml(`
From: "Robin Vale" <robin@example.org>
To: Sam Ortega <sam@example.com>
Cc: ops@example.net, "Jo" <jo@example.net>
Reply-To: Robin Desk <desk@example.org>
Subject: Re: Shelf order
Date: Tue, 02 Dec 2025 09:30:00 +1100
Message-ID: <reply-1@example.org>
In-Reply-To: <order-1@example.com>
References: <start-0@example.com>
 <order-1@example.com>
Content-Type: text/plain; charset=utf-8

Thanks Sam, Thursday works.

Robin

On Mon, 1 Dec 2025 at 17:02, Sam Ortega <sam@example.com>
wrote:
> Can you deliver the shelves on Thursday?
>
> Sam
`);

test('plain reply: headers, addresses, quote stripped, snippet', async () => {
  const m = await parseMessage(PLAIN_REPLY);
  assert.equal(m.messageId, 'reply-1@example.org');
  assert.equal(m.inReplyTo, 'order-1@example.com');
  assert.deepEqual(m.references, ['start-0@example.com', 'order-1@example.com']);
  assert.equal(m.subject, 'Re: Shelf order');
  assert.deepEqual(m.from, { name: 'Robin Vale', email: 'robin@example.org' });
  assert.deepEqual(m.replyTo, [{ name: 'Robin Desk', email: 'desk@example.org' }]);
  assert.deepEqual(m.to, [{ name: 'Sam Ortega', email: 'sam@example.com' }]);
  // No display name: the part before the @.
  assert.deepEqual(m.cc, [{ name: 'ops', email: 'ops@example.net' }, { name: 'Jo', email: 'jo@example.net' }]);
  assert.equal(m.date, Date.parse('2025-12-02T09:30:00+11:00'));
  assert.equal(m.bodyText, 'Thanks Sam, Thursday works.\n\nRobin');
  assert.equal(m.snippet, 'Thanks Sam, Thursday works. Robin');
  assert.deepEqual(m.attachments, []);
});

test('HTML-only mail becomes text with its links kept and no image clutter', async () => {
  const m = await parseMessage(eml(`
From: Newsletter <news@example.com>
To: sam@example.com
Subject: Winter range
Date: Wed, 03 Dec 2025 08:00:00 +0000
Message-ID: <news-7@example.com>
Content-Type: text/html; charset=utf-8

<html><body><h1>Winter range</h1><p>See the <a href="https://example.com/track?id=123">new coats</a> today.</p>
<img src="https://example.com/pixel.gif" alt="tracking pixel"><p>Kind regards</p></body></html>
`));
  assert.equal(m.bodyText, `Winter range\n\nSee the ${link('new coats', 'https://example.com/track?id=123')} today.\n\nKind regards`);
  assert.equal(m.snippet, 'Winter range See the new coats today. Kind regards');
  assert.ok(!m.bodyText.includes('pixel'));
  assert.equal(m.replyTo, null);
  assert.equal(m.hasHtml, true);
  assert.equal(m.problem, null);
});

test('attachments are listed by name, type and size; inline images are not', async () => {
  const m = await parseMessage(eml(`
From: Robin Vale <robin@example.org>
To: sam@example.com
Subject: Invoice
Date: Wed, 03 Dec 2025 08:00:00 +0000
Message-ID: <inv-1@example.org>
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="outer"

--outer
Content-Type: multipart/related; boundary="rel"

--rel
Content-Type: text/html; charset=utf-8

<p>Invoice attached.</p><img src="cid:logo@x">
--rel
Content-Type: image/png
Content-ID: <logo@x>
Content-Transfer-Encoding: base64

iVBORw0KGgo=
--rel--
--outer
Content-Type: application/pdf; name="invoice-42.pdf"
Content-Disposition: attachment; filename="invoice-42.pdf"
Content-Transfer-Encoding: base64

JVBERi0xLjQKJcfsj6IK
--outer
Content-Type: text/calendar; charset=utf-8
Content-Disposition: attachment

BEGIN:VCALENDAR
END:VCALENDAR
--outer--
`));
  assert.equal(m.bodyText, 'Invoice attached.');
  assert.deepEqual(m.attachments, [
    { filename: 'invoice-42.pdf', contentType: 'application/pdf', size: 15 },
    { filename: 'text/calendar', contentType: 'text/calendar', size: 30 },
  ]);
});

test('mail without a Message-ID gets a stable one; a missing Date header is reported as null', async () => {
  const src = eml(`
From: alerts@example.net
To: sam@example.com
Subject: Disk nearly full

Disk at 91%.
`);
  const a = await parseMessage(src);
  const b = await parseMessage(src);
  assert.match(a.messageId, /^reemail-[0-9a-f]{32}@local$/);
  assert.equal(a.messageId, b.messageId);
  assert.equal(a.date, null);
  assert.deepEqual(a.from, { name: 'alerts', email: 'alerts@example.net' });
});

test('an unreadable Date header is null, not "now"', async () => {
  const m = await parseMessage(eml(`
From: alerts@example.net
To: sam@example.com
Subject: x
Date: sometime last week
Message-ID: <d@example.net>

x
`));
  assert.equal(m.date, null);
});

test('mail with no From uses Sender; with neither it is kept with no sender and says so', async () => {
  const sender = await parseMessage(eml(`
Sender: Mail Robot <robot@example.net>
To: sam@example.com
Subject: who sent this
Message-ID: <sender@example.net>

x
`));
  assert.deepEqual(sender.from, { name: 'Mail Robot', email: 'robot@example.net' });
  assert.equal(sender.problem, null);
  const none = await parseMessage(eml(`
To: sam@example.com
Subject: who sent this
Message-ID: <nofrom@example.net>

x
`));
  assert.deepEqual(none.from, { name: '', email: '' });
  assert.equal(none.problem, 'This email has no sender address.');
  assert.equal(none.bodyText, 'x');
  assert.equal(none.hasHtml, false);
});

test('a forward keeps the forwarded message', async () => {
  const m = await parseMessage(eml(`
From: Jo <jo@example.net>
To: sam@example.com
Subject: Fwd: Shelf order
Message-ID: <fwd-1@example.net>
Content-Type: text/plain; charset=utf-8

FYI below.

---------- Forwarded message ---------
From: Robin Vale <robin@example.org>
Date: Mon, 1 Dec 2025 at 17:02
Subject: Shelf order
To: Jo <jo@example.net>

Can you deliver the shelves on Thursday?
`));
  assert.ok(m.bodyText.includes('Can you deliver the shelves on Thursday?'));
});

test('quote stripping: the common reply formats', () => {
  assert.equal(stripQuoted('Yes please.\n\n-----Original Message-----\nFrom: Sam\nSent: Monday\n\nOld text'), 'Yes please.');
  assert.equal(stripQuoted('Done.\n\n________________________________\nFrom: Sam Ortega <sam@example.com>\nSent: Monday, 1 December 2025 5:02 PM\nTo: Robin\nSubject: Shelf order\n\nOld'), 'Done.');
  assert.equal(stripQuoted('Done.\n\nFrom: Sam Ortega <sam@example.com>\nDate: Monday, 1 December 2025 at 5:02 pm\nTo: Robin\nSubject: Re: x\n\nOld'), 'Done.');
  assert.equal(stripQuoted('Klappt.\n\nAm 01.12.2025 um 17:02 schrieb Sam Ortega <sam@example.com>:\n> Alt'), 'Klappt.');
  assert.equal(stripQuoted("D'accord.\n\nLe lun. 1 déc. 2025 à 17:02, Sam <sam@example.com> a écrit :\n> Ancien"), "D'accord.");
  assert.equal(stripQuoted('Fine by me.\n\n> old line one\n> old line two\n'), 'Fine by me.');
  // Inline answers between quoted lines stay; only the trailing quote goes.
  assert.equal(stripQuoted('> Thursday?\nYes.\n> Ten shelves?\nTwelve.\n> Thanks\n> Sam'), '> Thursday?\nYes.\n> Ten shelves?\nTwelve.');
  // Bottom-posting: nothing written above the attribution, so the reply below it is kept.
  const bottom = 'On Mon, 1 Dec 2025, Sam wrote:\n> Thursday?\n\nYes, Thursday.';
  assert.equal(stripQuoted(bottom), bottom);
  // A message that is all quote is left as it is rather than emptied.
  assert.equal(stripQuoted('> only quoted'), '> only quoted');
  // "From:" in ordinary prose is not a header block.
  assert.equal(stripQuoted('Notes\nFrom: the meeting\nNothing else.'), 'Notes\nFrom: the meeting\nNothing else.');
});

test('body text is capped at 100 KB without splitting a character, snippet near 200 characters', () => {
  const long = 'é'.repeat(BODY_CAP_BYTES);
  const capped = capText(long);
  assert.ok(Buffer.byteLength(capped) <= BODY_CAP_BYTES);
  assert.ok(!capped.includes('\uFFFD'));
  assert.equal(capped.length, BODY_CAP_BYTES / 2);
  const snippet = makeSnippet('word '.repeat(100));
  assert.ok(snippet.length <= 200 && snippet.length > 150);
  assert.equal(makeSnippet('  a\n\n b\t c  '), 'a b c');
});

test('subjects: reply prefixes and normalisation', () => {
  for (const s of ['Re: x', 'RE: x', 'Aw: x', 'SV: x', 'Re[2]: x', 'Antw: x', '回复：x']) assert.ok(hasReplyPrefix(s), s);
  for (const s of ['Fwd: x', 'Regarding x', 'Report: x']) assert.ok(!hasReplyPrefix(s), s);
  assert.equal(normaliseSubject('Re: Fwd: RE:  Shelf   Order '), 'shelf order');
  assert.equal(replySubject('Shelf order'), 'Re: Shelf order');
  assert.equal(replySubject('RE: Shelf order'), 'RE: Shelf order');
});

// ───────────── round three: HTML first, links, invisible padding, unreadable mail, parseFull ─────────────

/** A bank-style statement notice: a plain-text part full of literal entities, and an HTML part with a padded preheader. */
const BANK = eml(`
From: Example Bank <notices@bank.example>
To: sam@example.com
Subject: Your statement is ready
Date: Thu, 04 Dec 2025 08:00:00 +1100
Message-ID: <statement-12@bank.example>
MIME-Version: 1.0
Content-Type: multipart/alternative; boundary="alt"

--alt
Content-Type: text/plain; charset=utf-8

ExampleBank&#847;&zwnj; &#847;&zwnj; &#847;&zwnj; &#847;&zwnj; &#847;&zwnj;
Your statement is ready.
--alt
Content-Type: text/html; charset=utf-8

<html><body><div style="display:none">Your December statement&#847;&zwnj; &#847;&zwnj; &#847;&zwnj; &#847;&zwnj;&nbsp;&#847;&zwnj; &#847;&zwnj;</div>
<div>&#847;&zwnj; &#847;&zwnj; &#847;&zwnj; &#8203;&#8288;&#65279;</div>
<p>Hi Sam, your statement is ready in the <a href="https://bank.example/app?s=12">app</a>.</p>
<p>Questions? <a href="mailto:help@bank.example">Write to us</a> or call.</p>
</body></html>
--alt--
`);

test('the HTML version is preferred, with links kept and invisible padding gone', async () => {
  const m = await parseMessage(BANK);
  assert.equal(m.bodyText, [
    'Your December statement',
    '',
    `Hi Sam, your statement is ready in the ${link('app', 'https://bank.example/app?s=12')}.`,
    '',
    `Questions? ${link('Write to us', 'mailto:help@bank.example')} or call.`,
  ].join('\n'));
  assert.ok(!m.bodyText.includes('&#847;'), 'nothing from the plain-text part');
  assert.equal(m.snippet, 'Your December statement Hi Sam, your statement is ready in the app. Questions? Write to us or call.');
  assert.ok(!MARKER.test(m.snippet));
  assert.equal(m.hasHtml, true);
});

test('links: only http, https and mailto; empty text shows the url; a link around a table; nested and planted markers', async () => {
  const m = await parseMessage(eml(`
From: Shop <news@shop.example>
To: sam@example.com
Subject: Offers
Message-ID: <offers-1@shop.example>
Content-Type: text/html; charset=utf-8

<p>A <a href="javascript:alert(1)">script</a>, a <a href="/relative">relative</a>, an <a name="top">anchor</a> and a <a href="ftp://x.example/f">file</a>.</p>
<p><a href="https://shop.example/banner"><img src="https://shop.example/banner.png" alt="Sale"></a></p>
<p><a href="https://shop.example/button"><table><tr><td>Shop</td></tr><tr><td>now</td></tr></table></a></p>
<p><a href="https://shop.example/outer">Outer <a href="https://shop.example/inner">inner</a></a></p>
<p>Planted &#xE000;fake&#xE001;https://evil.example&#xE002; and \uE000raw\uE001https://evil.example\uE002 here.</p>
<pre>pre &#xE000;fake&#xE001;https://evil.example&#xE002;</pre>
<p><a href="  https://shop.example/a
b  ">wrapped href</a></p>
`));
  const lines = m.bodyText.split('\n').filter(l => l !== '');
  assert.deepEqual(lines, [
    'A script, a relative, an anchor and a file.',
    link('https://shop.example/banner', 'https://shop.example/banner'),
    link('Shop now', 'https://shop.example/button'),
    // A link inside a link (broken HTML) is part of the outer one's text.
    link('Outer inner', 'https://shop.example/outer'),
    'Planted fakehttps://evil.example and rawhttps://evil.example here.',
    'pre fakehttps://evil.example',
    link('wrapped href', 'https://shop.example/ab'),
  ]);
});

test('plain-text mail: invisible characters and planted markers removed, emoji kept', async () => {
  const m = await parseMessage(eml(`
From: Jo <jo@example.net>
To: sam@example.com
Subject: Plans
Message-ID: <plans-1@example.net>
Content-Type: text/plain; charset=utf-8

\u034F\u200C \u034F\u200C \u034F\u200C
Meet at the caf\u00ADe at 10? \u{1F469}\u200D\u{1F4BB} brings the laptop.\u200B
Not a link: \uE000x\uE001https://evil.example\uE002
`));
  assert.equal(m.bodyText, 'Meet at the cafe at 10? \u{1F469}\u200D\u{1F4BB} brings the laptop.\nNot a link: xhttps://evil.example');
  assert.equal(m.hasHtml, false);
});

test('quote stripping works on HTML replies from Gmail, Outlook and Apple Mail', async () => {
  const reply = (html: string) => parseMessage(eml(`
From: Robin Vale <robin@example.org>
To: sam@example.com
Subject: Re: Shelf order
Message-ID: <r-${Math.random()}@example.org>
Content-Type: text/html; charset=utf-8

${html}
`));
  const gmail = await reply('<div dir="ltr">Thanks, Thursday works.<br></div><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Mon, 1 Dec 2025 at 17:02, Sam Ortega &lt;<a href="mailto:sam@example.com">sam@example.com</a>&gt; wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex"><div dir="ltr">Can you deliver?<div><br></div><div>Sam</div></div></blockquote></div>');
  assert.equal(gmail.bodyText, 'Thanks, Thursday works.');
  const outlook = await reply('<div>Done, see the <a href="https://example.org/q">quote</a>.</div><div id="appendonsend"></div><hr style="display:inline-block;width:98%" tabindex="-1"><div id="divRplyFwdMsg" dir="ltr"><font face="Calibri, sans-serif" style="font-size:11pt" color="#000000"><b>From:</b> Sam Ortega &lt;sam@example.com&gt;<br><b>Sent:</b> Monday, 1 December 2025 5:02 PM<br><b>To:</b> Robin<br><b>Subject:</b> Shelf order</font><div>&nbsp;</div></div><div>Old text</div>');
  assert.equal(outlook.bodyText, `Done, see the ${link('quote', 'https://example.org/q')}.`);
  const apple = await reply('<div>Yes, that works.</div><div><br><blockquote type="cite"><div>On 1 Dec 2025, at 17:02, Sam Ortega &lt;sam@example.com&gt; wrote:</div><br><div><div>Can you deliver?</div></div></blockquote></div><br>');
  assert.equal(apple.bodyText, 'Yes, that works.');
});

test('a message the parser cannot read is kept as it arrived, says so, and is reported', async () => {
  // Over the parser's 1 MB limit for a header block.
  const pad = Array.from({ length: 20_000 }, (_, i) => `X-Pad-${i}: ${'a'.repeat(60)}`).join('\r\n');
  const head = 'From: "Robin Vale" <robin@example.org>\r\nSubject: Shelf order\r\nDate: Tue, 02 Dec 2025 09:30:00 +1100\r\nMessage-ID: <big-1@example.org>\r\n';
  const src = Buffer.from(`${head}${pad}\r\n\r\nPlease send \uE000twelve\uE001https://x.example\uE002 shelves.\r\n`);
  await assert.rejects(parseMessage(src), /header size/);
  const reasons: string[] = [];
  const m = await readMessage(src, r => reasons.push(r));
  assert.deepEqual(reasons, ['Max header size for a MIME node exceeded']);
  assert.equal(m.problem, "reemail couldn't read this email (Max header size for a MIME node exceeded), so it is shown as it arrived.");
  assert.equal(m.subject, 'Shelf order');
  assert.deepEqual(m.from, { name: 'Robin Vale', email: 'robin@example.org' });
  assert.equal(m.date, Date.parse('2025-12-02T09:30:00+11:00'));
  assert.equal(m.messageId, 'big-1@example.org');
  assert.ok(m.bodyText.startsWith('From: "Robin Vale" <robin@example.org>\nSubject: Shelf order\n'), 'the raw source, with Unix line endings');
  assert.equal(Buffer.byteLength(m.bodyText), BODY_CAP_BYTES);
  assert.equal(m.snippet, 'Please send twelvehttps://x.example shelves.');
  assert.ok(!MARKER.test(m.bodyText) && !MARKER.test(m.snippet));
  assert.deepEqual([m.attachments, m.hasHtml, m.to, m.cc, m.replyTo, m.inReplyTo], [[], false, [], [], null, null]);

  // Without readable headers: empty fields and the stable made-up id.
  const bare = Buffer.from(`X-Pad: ${'b'.repeat(1_200_000)}\r\n\r\nbody`);
  const b = await readMessage(bare, () => {});
  assert.deepEqual([b.subject, b.from, b.date], ['', { name: '', email: '' }, null]);
  assert.match(b.messageId, /^reemail-[0-9a-f]{32}@local$/);
  assert.equal(b.messageId, (await readMessage(bare, () => {})).messageId);

  // A readable message goes straight through.
  const ok = await readMessage(PLAIN_REPLY, () => { throw new Error('not unreadable'); });
  assert.equal(ok.bodyText, 'Thanks Sam, Thursday works.\n\nRobin');
});

test('the cap never leaves half a link', () => {
  const url = 'https://example.com/' + 'p'.repeat(50);
  const before = 'a'.repeat(BODY_CAP_BYTES - 30);
  const capped = capText(before + link('the link text', url) + ' tail');
  assert.equal(capped, before);
  // A link that fits whole is kept.
  const fits = 'a'.repeat(BODY_CAP_BYTES - 200) + link('ok', url) + 'b'.repeat(500);
  const kept = capText(fits);
  assert.ok(kept.includes(link('ok', url)));
  assert.ok(Buffer.byteLength(kept) <= BODY_CAP_BYTES);
  assert.equal(makeSnippet(`Read ${link('the terms', url)} first.`), 'Read the terms first.');
});

test('parseFull: the whole text and HTML, and every attachment with its contents, in parseMessage order', async () => {
  const src = eml(`
From: Robin Vale <robin@example.org>
To: sam@example.com
Subject: Re: Invoice
Message-ID: <full-1@example.org>
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="outer"

--outer
Content-Type: multipart/related; boundary="rel"

--rel
Content-Type: text/html; charset=utf-8

<p>Invoice <a href="https://example.org/i/42">42</a> attached.</p><img src="cid:logo@x"><blockquote>On Monday you wrote:<br>Old</blockquote>
--rel
Content-Type: image/png
Content-ID: <logo@x>
Content-Transfer-Encoding: base64

iVBORw0KGgo=
--rel--
--outer
Content-Type: application/pdf; name="invoice-42.pdf"
Content-Disposition: attachment; filename="invoice-42.pdf"
Content-Transfer-Encoding: base64

JVBERi0xLjQKJcfsj6IK
--outer
Content-Type: text/plain; name="notes.txt"
Content-Disposition: attachment; filename="notes.txt"

Twelve shelves.
--outer--
`);
  const full = await parseFull(src);
  const listed = (await parseMessage(src)).attachments;
  assert.equal(full.text, `Invoice ${link('42', 'https://example.org/i/42')} attached.\n\n> On Monday you wrote:\n> Old`);
  assert.match(full.html!, /<img src="cid:logo@x">/);
  assert.deepEqual(full.attachments.map(a => [a.filename, a.contentType, a.related, a.contentId, a.content.length]), [
    ['image/png', 'image/png', true, 'logo@x', 8],
    ['invoice-42.pdf', 'application/pdf', false, null, 15],
    ['notes.txt', 'text/plain', false, null, 15],
  ]);
  assert.deepEqual(full.attachments.filter(a => !a.related).map(a => ({ filename: a.filename, contentType: a.contentType, size: a.content.length })), listed);
  assert.equal(full.attachments[2]!.content.toString(), 'Twelve shelves.');
  assert.equal((await parseFull(PLAIN_REPLY)).html, null);
});
