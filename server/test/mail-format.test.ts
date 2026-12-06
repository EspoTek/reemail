// How outgoing mail is laid out (src/mail/format.ts): as Gmail lays it out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { embeddable, gmailDate, plainBody } from '../src/mail/format.ts';

test('what the user wrote: a div per line as Gmail writes it, a blank line holding a <br>, the text as written', () => {
  const body = plainBody('Hi Jo,\n\nSee you at 10.\nSam\n\n');
  assert.equal(body.text, 'Hi Jo,\n\nSee you at 10.\nSam\n\n');
  assert.equal(body.html, '<div dir="ltr">Hi Jo,<div><br></div><div>See you at 10.</div><div>Sam</div></div>');
  assert.equal(plainBody('').html, '<div dir="ltr"><br></div>');
  assert.equal(plainBody('a\r\nb').html, '<div dir="ltr">a<div>b</div></div>');
});

test('what the user wrote is text, never markup', () => {
  assert.equal(plainBody('<b>5 > 3</b> & "quotes" \'too\'').html,
    '<div dir="ltr">&lt;b&gt;5 &gt; 3&lt;/b&gt; &amp; &quot;quotes&quot; &#39;too&#39;</div>');
});

test('web and email addresses become links, without the punctuation around them', () => {
  const html = (s: string) => plainBody(s).html.slice('<div dir="ltr">'.length, -'</div>'.length);
  assert.equal(html('See https://example.com/a?b=1&c=2.'), 'See <a href="https://example.com/a?b=1&amp;c=2">https://example.com/a?b=1&amp;c=2</a>.');
  assert.equal(html('(at www.example.org)'), '(at <a href="http://www.example.org">www.example.org</a>)');
  assert.equal(html('the page https://en.example.org/wiki/Thing_(idea), ok'),
    'the page <a href="https://en.example.org/wiki/Thing_(idea)">https://en.example.org/wiki/Thing_(idea)</a>, ok');
  assert.equal(html('Mail jo.park+shop@example.net!'), 'Mail <a href="mailto:jo.park+shop@example.net">jo.park+shop@example.net</a>!');
  assert.equal(html('two: http://a.example and b@c.example'),
    'two: <a href="http://a.example">http://a.example</a> and <a href="mailto:b@c.example">b@c.example</a>');
  assert.equal(html('no link: example dot com, x@y'), 'no link: example dot com, x@y');
});

test('runs of spaces and indents are kept', () => {
  assert.equal(plainBody('a  b   c\n  indented').html, '<div dir="ltr">a &nbsp;b &nbsp; c<div>&nbsp;&nbsp;indented</div></div>');
});

test('gmailDate: Gmail\'s date in the writer\'s time zone, summer time included, midnight as 00', () => {
  const at = Date.UTC(2026, 10, 30, 8, 41);
  assert.equal(gmailDate(at, 'Europe/Paris'), 'Mon, 30 Nov 2026 at 09:41');
  assert.equal(gmailDate(at, 'America/New_York'), 'Mon, 30 Nov 2026 at 03:41');
  assert.equal(gmailDate(at, 'Pacific/Kiritimati'), 'Mon, 30 Nov 2026 at 22:41');
  assert.equal(gmailDate(Date.UTC(2026, 6, 1, 7, 41), 'Europe/Paris'), 'Wed, 1 Jul 2026 at 09:41');
  assert.equal(gmailDate(Date.UTC(2026, 0, 1, 23, 5), 'Europe/Paris'), 'Fri, 2 Jan 2026 at 00:05');
  assert.equal(gmailDate(Date.UTC(2026, 8, 9, 12, 0), 'UTC'), 'Wed, 9 Sep 2026 at 12:00');
});

test('embeddable: a whole document keeps its style sheets and its body (as a div with the body\'s attributes)', () => {
  assert.equal(
    embeddable('<?xml version="1.0"?><!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><title>Receipt</title>' +
      '<style type="text/css">.t{color:red}</style><link rel="stylesheet" href="https://x.example/a.css"><style>p{margin:0}</style></head>\n' +
      '<BODY class="b" style="background:#eee"><p class="t">Paid</p></BODY></html>\n'),
    '<style type="text/css">.t{color:red}</style><style>p{margin:0}</style><div class="b" style="background:#eee"><p class="t">Paid</p></div>');
});

test('embeddable: a fragment is kept as it is, and a body that is never closed is closed', () => {
  assert.equal(embeddable('<div dir="ltr">Hi<div><br></div></div>'), '<div dir="ltr">Hi<div><br></div></div>');
  assert.equal(embeddable('<body><p>cut off'), '<div><p>cut off</div>');
  assert.equal(embeddable('<html><p>no head or body</p></html>'), '<p>no head or body</p>');
});
