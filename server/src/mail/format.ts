// How outgoing mail is laid out: as Gmail lays it out. What the user writes goes out as HTML (Gmail's markup: a div
// per line, links made clickable, no fonts set, so the reader's mail client shows it in its own) with the same text
// as the plain-text version. A reply quotes the email it answers below an "On ... wrote:" line, and a forward
// carries the forwarded email as it looked, below Gmail's "Forwarded message" header.
import type { Person } from '../types.ts';

/** An email's text and HTML versions. */
export interface Body { text: string; html: string }

/** The email being answered or forwarded, as reemail stores and fetches it. */
export interface Original {
  from: Person;
  to: Person[];
  cc: Person[];
  subject: string;
  /** When it was sent (ms). */
  date: number;
  /** Its body as plain text, links as markers (U+E000 text U+E001 url U+E002), nothing cut. */
  text: string;
  /** Its HTML version, or null when it has none. */
  html: string | null;
}

// Gmail's own markup for a quoted email and its attribution line.
const QUOTE_OPEN = '<div class="gmail_quote gmail_quote_container">';
const ATTR_OPEN = '<div dir="ltr" class="gmail_attr">';
const BLOCKQUOTE_OPEN = '<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">';

/** What the user wrote, by itself: a new email. */
export function plainBody(text: string): Body {
  return { text, html: writtenHtml(text) };
}

/** A reply: what the user wrote, then the email it answers, quoted under "On <date>, <sender> wrote:". */
export function replyBody(text: string, original: Original, timeZone: string): Body {
  const when = gmailDate(original.date, timeZone);
  const quoted = plainLinks(original.text).split('\n').map(line => (line === '' ? '>' : `> ${line}`)).join('\n');
  return {
    text: `${text.trimEnd()}\n\nOn ${when}, ${senderText(original.from)} wrote:\n\n${quoted}\n`,
    html: `${writtenHtml(text)}<br>${QUOTE_OPEN}${ATTR_OPEN}On ${esc(when)}, ${senderHtml(original.from, false)} wrote:<br></div>` +
      `${BLOCKQUOTE_OPEN}${originalHtml(original)}</blockquote></div>`,
  };
}

/** A forward: what the user wrote (perhaps nothing), then the forwarded email under Gmail's header naming who, when and what. */
export function forwardBody(text: string, original: Original, timeZone: string): Body {
  const when = gmailDate(original.date, timeZone);
  const header = [
    '---------- Forwarded message ---------',
    `From: ${senderText(original.from)}`,
    `Date: ${when}`,
    `Subject: ${original.subject}`,
    ...(original.to.length > 0 ? [`To: ${original.to.map(personText).join(', ')}`] : []),
    ...(original.cc.length > 0 ? [`Cc: ${original.cc.map(personText).join(', ')}`] : []),
  ].join('\n');
  const headerHtml = [
    '---------- Forwarded message ---------',
    `From: ${senderHtml(original.from, true)}`,
    `Date: ${esc(when)}`,
    `Subject: ${esc(original.subject)}`,
    ...(original.to.length > 0 ? [`To: ${original.to.map(personHtml).join(', ')}`] : []),
    ...(original.cc.length > 0 ? [`Cc: ${original.cc.map(personHtml).join(', ')}`] : []),
  ].map(line => `${line}<br>`).join('');
  return {
    text: `${text.trimEnd()}${text.trim() === '' ? '' : '\n\n'}${header}\n\n${plainLinks(original.text)}`,
    html: `${writtenHtml(text)}<br>${QUOTE_OPEN}${ATTR_OPEN}${headerHtml}</div><br><br>${originalHtml(original)}</div>`,
  };
}

/** Link markers (U+E000 text U+E001 url U+E002) as plain text: "text <url>", or the url alone when they are the same. */
export function plainLinks(text: string): string {
  return text.replace(LINK, (_m, label: string, url: string) =>
    label === url || label.trim() === '' ? url : `${label} <${url}>`);
}

/** "Sun, 7 Dec 2026 at 09:41" in the user's time zone, as Gmail writes the date of a quoted or forwarded email. */
export function gmailDate(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const part = (type: Intl.DateTimeFormatPartTypes): string => {
    const found = parts.find(p => p.type === type);
    if (found === undefined) throw new Error(`reemail: no ${type} in the date ${ms} in ${timeZone}`);
    return found.value;
  };
  return `${part('weekday')}, ${part('day')} ${MONTHS[Number(part('month')) - 1]} ${part('year')} at ${part('hour')}:${part('minute')}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ───────────── what the user wrote ─────────────

/**
 * Plain text as Gmail writes it in HTML: the first line, then each further line in a div of its own (a blank one
 * holds a <br>), all inside <div dir="ltr">. Runs of spaces are kept, and web and email addresses become links.
 */
function writtenHtml(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').trimEnd().split('\n');
  const line = (l: string) => (l === '' ? '<br>' : lineHtml(l));
  return `<div dir="ltr">${line(lines[0]!)}${lines.slice(1).map(l => `<div>${line(l)}</div>`).join('')}</div>`;
}

// A web address (with its scheme, or starting www.) or an email address.
const LINKABLE = /\b(?:https?:\/\/|www\.)[^\s<>"]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/gi;

function lineHtml(line: string): string {
  let out = '';
  let at = 0;
  for (const m of line.matchAll(LINKABLE)) {
    const found = trimLinkEnd(m[0]);
    const href = found.includes('@') && !/^(https?:\/\/|www\.)/i.test(found) ? `mailto:${found}`
      : /^www\./i.test(found) ? `http://${found}` : found;
    out += esc(line.slice(at, m.index)) + `<a href="${esc(href)}">${esc(found)}</a>`;
    at = m.index + found.length;
  }
  // Two spaces in a row would show as one: every second one is a no-break space, and so is one starting the line.
  return (out + esc(line.slice(at))).replace(/ {2}/g, ' &nbsp;').replace(/^ /, '&nbsp;');
}

/** A link found in text, without the punctuation that ends the sentence around it (a closing bracket only when it opened none). */
function trimLinkEnd(link: string): string {
  let out = link;
  for (;;) {
    const trimmed = out.replace(/[.,;:!?'"]+$/, '');
    const unopened = trimmed.endsWith(')') && (trimmed.match(/\(/g) ?? []).length < (trimmed.match(/\)/g) ?? []).length;
    const next = unopened ? trimmed.slice(0, -1) : trimmed;
    if (next === out) return out;
    out = next;
  }
}

// ───────────── the original email ─────────────

/**
 * The original's own HTML, ready to sit inside the new email. A plain-text email (whose text has no link markers:
 * those come only from HTML) as Gmail quotes one: a <br> per line, its web and email addresses made links.
 */
function originalHtml(original: Original): string {
  if (original.html !== null) return embeddable(original.html);
  return original.text.split('\n').map(lineHtml).join('<br>\n');
}

/**
 * An email's HTML as a part of another: what was in its <body> (in a div that keeps the body's attributes, its
 * background colour for one), with the style sheets from its <head>. The rest of the head and the document's own
 * <html> and doctype go, as they cannot sit inside another email's body.
 */
export function embeddable(html: string): string {
  const head = /<head\b[^>]*>([\s\S]*?)<\/head\s*>/i.exec(html);
  const styles = head === null ? '' : (head[1]!.match(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi) ?? []).join('');
  let rest = head === null ? html : html.slice(0, head.index) + html.slice(head.index + head[0].length);
  rest = rest.replace(/<!doctype[^>]*>|<\?xml[^>]*\?>|<\/?html\b[^>]*>/gi, '');
  const open = /<body\b([^>]*)>/i.exec(rest);
  if (open !== null) {
    rest = rest.slice(0, open.index) + `<div${open[1]}>` + rest.slice(open.index + open[0].length);
    rest = /<\/body\s*>/i.test(rest) ? rest.replace(/<\/body\s*>/i, '</div>') : rest + '</div>';
  }
  return styles + rest.trim();
}

// ───────────── people ─────────────

/** A sender as a forward or attribution names them; an email with no sender address has only the name it gave, if any. */
function senderText(p: Person): string {
  return p.email === '' ? (p.name || 'unknown') : personText(p);
}

function senderHtml(p: Person, bold: boolean): string {
  if (p.email === '') return esc(p.name || 'unknown');
  if (!hasName(p)) return mailto(p.email);
  // Gmail's forward header sets the sender's name in bold.
  return bold
    ? `<b class="gmail_sendername" dir="auto">${esc(p.name)}</b> <span dir="auto">&lt;${mailto(p.email)}&gt;</span>`
    : personHtml(p);
}

/** "Name <address>", or the address alone when the name is only its local part (as reemail fills in when there is none). */
function personText(p: Person): string {
  return hasName(p) ? `${p.name} <${p.email}>` : p.email;
}

function personHtml(p: Person): string {
  return hasName(p) ? `${esc(p.name)} &lt;${mailto(p.email)}&gt;` : mailto(p.email);
}

function hasName(p: Person): boolean {
  return p.name !== '' && p.name !== p.email.split('@')[0];
}

function mailto(email: string): string {
  return `<a href="mailto:${esc(email)}">${esc(email)}</a>`;
}

// ───────────── helpers ─────────────

const LINK = /([^-]*)([^-]*)/g;

/** Text made safe to put in HTML, attribute values included. */
export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
