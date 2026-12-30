// How outgoing mail is laid out (src/mail/format.ts): as Gmail lays it out, with rich formatting sanitized.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { embeddable, gmailDate, prepareWritten, writtenBody } from '../src/mail/format.ts';

test('prepareWritten: rich HTML becomes Gmail-wrapped HTML and matching plain text', () => {
  const w = prepareWritten('Hi Jo,<div><br></div><div>See you at <b>10</b>.</div><div><i>Sam</i></div>');
  assert.equal(w.empty, false);
  assert.deepEqual(w.inlineUploadIds, []);
  const body = writtenBody(w);
  assert.equal(body.text, 'Hi Jo,\n\nSee you at 10.\nSam');
  assert.equal(body.html, '<div dir="ltr">Hi Jo,<div><br></div><div>See you at <b>10</b>.</div><div><i>Sam</i></div></div>');
  assert.equal(prepareWritten('').empty, true);
  assert.equal(prepareWritten('<div><br></div>').empty, true);
  assert.equal(writtenBody(prepareWritten('')).html, '<div dir="ltr"><br></div>');
});

test('prepareWritten: keeps fonts, sizes, colors, lists, links, blockquotes and tables; converts <font>', () => {
  const w = prepareWritten(
    '<font face="Georgia, serif" size="4" color="#c0392b">Headline</font>' +
    '<div style="text-align:center"><span style="background-color:#fff3b0;font-weight:bold">Note</span></div>' +
    '<ul><li>One</li><li><a href="https://example.com/a">Two</a></li></ul>' +
    '<blockquote>Quoted bit</blockquote>' +
    '<table><tr><td style="border:1px solid #ccc;padding:4px">Cell</td></tr></table>',
  );
  const html = w.toHtml(() => '');
  assert.ok(html.includes('<span style="font-family:Georgia, serif;font-size:large;color:#c0392b">Headline</span>'), html);
  assert.ok(html.includes('<div style="text-align:center"><span style="background-color:#fff3b0;font-weight:bold">Note</span></div>'), html);
  assert.ok(html.includes('<ul><li>One</li><li><a href="https://example.com/a">Two</a></li></ul>'), html);
  assert.ok(html.includes('<blockquote style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">Quoted bit</blockquote>'), html);
  assert.ok(html.includes('<table><tr><td style="border:1px solid #ccc;padding:4px">Cell</td></tr></table>'), html);
  assert.equal(w.plainText, 'Headline\nNote\n * One\n * Two <https://example.com/a>\n\n> Quoted bit\n\nCell');
  assert.ok(w.shownText.includes('\uE000Two\uE001https://example.com/a\uE002'));
});

test('prepareWritten: strips scripts, event handlers, unsafe urls and unsafe CSS', () => {
  const w = prepareWritten(
    '<script>alert(1)</script><style>body{display:none}</style>' +
    '<div onclick="evil()" style="position:fixed;color:#111;background-image:url(https://x.test/p);font-family:Verdana">Safe</div>' +
    '<a href="javascript:alert(1)">Click</a> <img src="data:image/png;base64,AAAA"> <img src="javascript:evil()">' +
    '<iframe src="https://evil.test"></iframe>',
  );
  const html = w.toHtml(() => '');
  assert.doesNotMatch(html, /script|onclick|position|background-image|javascript:|data:|iframe|<style/i);
  assert.equal(html, '<div dir="ltr"><div style="color:#111;font-family:Verdana">Safe</div>Click  </div>');
  assert.equal(w.plainText, 'Safe\nClick');
});

test('prepareWritten: collects inline upload images in order (deduped) and rewrites them to cid:', () => {
  const w = prepareWritten('<p>Look:</p><img src="/api/uploads/up_1" alt="Chart" width="400" style="max-width:100%"><img src="/api/uploads/up_2"><img src="/api/uploads/up_1">');
  assert.deepEqual(w.inlineUploadIds, ['up_1', 'up_2']);
  assert.equal(w.empty, false);
  const html = w.toHtml(id => `cid-${id}@example.com`);
  assert.equal(html, '<div dir="ltr"><p>Look:</p><img src="cid:cid-up_1@example.com" alt="Chart" width="400" style="max-width:100%"><img src="cid:cid-up_2@example.com"><img src="cid:cid-up_1@example.com"></div>');

  // An image-only message is not empty.
  const imgOnly = prepareWritten('<img src="/api/uploads/shot1">');
  assert.equal(imgOnly.empty, false);
  assert.equal(imgOnly.plainText, '');
  assert.deepEqual(imgOnly.inlineUploadIds, ['shot1']);
});

test('web and email addresses in text nodes become links, without touching existing links or code', () => {
  const html = (s: string) => prepareWritten(s).toHtml(() => '').slice('<div dir="ltr">'.length, -'</div>'.length);
  assert.equal(html('See https://example.com/a?b=1&amp;c=2.'), 'See <a href="https://example.com/a?b=1&amp;c=2">https://example.com/a?b=1&amp;c=2</a>.');
  assert.equal(html('(at www.example.org)'), '(at <a href="http://www.example.org">www.example.org</a>)');
  assert.equal(html('the page https://en.example.org/wiki/Thing_(idea), ok'),
    'the page <a href="https://en.example.org/wiki/Thing_(idea)">https://en.example.org/wiki/Thing_(idea)</a>, ok');
  assert.equal(html('Mail jo.park+shop@example.net!'), 'Mail <a href="mailto:jo.park+shop@example.net">jo.park+shop@example.net</a>!');
  assert.equal(html('<a href="https://a.example">https://a.example</a> and <code>https://b.example</code>'),
    '<a href="https://a.example">https://a.example</a> and <code>https://b.example</code>');
});

test('non-breaking spaces are preserved as &nbsp;', () => {
  assert.equal(prepareWritten('a &nbsp;b<div>&nbsp;&nbsp;indented</div>').toHtml(() => ''),
    '<div dir="ltr">a &nbsp;b<div>&nbsp;&nbsp;indented</div></div>');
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
