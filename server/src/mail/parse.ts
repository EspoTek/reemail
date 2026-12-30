// Turns one raw message into the fields reemail stores. Attachments are counted as they stream past and never held
// in memory, so a message with a large attachment costs little more than its source. `parseFull` reads a message
// whole instead (its text, its HTML and its attachments' contents) to open an attachment, show an email as it was
// sent, or forward it.
//
// The body is plain text, made from the HTML version when there is one. A link in it is written as
// U+E000 <link text> U+E001 <url> U+E002 (only for http:, https: and mailto: urls); the web app shows it as a link.
import { createHash, randomBytes } from 'node:crypto';
import { MailParser } from 'mailparser';
import type { AddressObject, AttachmentStream, EmailAddress, HeaderLines, MessageText } from 'mailparser';
import { convert } from 'html-to-text';
import type { DomNode, FormatCallback, RecursiveCallback } from 'html-to-text';
import type { Person } from '../types.ts';
import { hasForwardPrefix } from './subject.ts';

export interface AttachmentInfo { filename: string; contentType: string; size: number }

export interface ParsedMessage {
  /** Message-ID without angle brackets. Mail without one gets a stable id made from its content. */
  messageId: string;
  inReplyTo: string | null;
  references: string[];
  subject: string;
  from: Person;
  /** Reply-To addresses, or null when the message has no Reply-To header. */
  replyTo: Person[] | null;
  to: Person[];
  cc: Person[];
  /** From the Date header (ms), or null when the header is missing or unreadable: the caller then uses the server's received date. */
  date: number | null;
  bodyText: string;
  snippet: string;
  attachments: AttachmentInfo[];
  /** A sentence when the message could not be read fully (shown above its body); null for normal mail. */
  problem: string | null;
  /** The message has an HTML version. */
  hasHtml: boolean;
}

/**
 * The version of what parseMessage makes (body text, snippet, attachments, problem, hasHtml). Bump it when that
 * changes: the mail engine reads stored messages made by an older version again from the mail server.
 * 2: body from the HTML version, links kept, invisible padding removed, problem and hasHtml.
 */
export const PARSER_VERSION = 2;

/** The most body text stored per message, in bytes of UTF-8. */
export const BODY_CAP_BYTES = 100 * 1024;
const SNIPPET_CHARS = 200;

export const NO_SENDER = 'This email has no sender address.';

/** A message whose source could not be read at all, kept as it arrived: this sentence is shown above it. */
export function unreadableProblem(reason: string): string {
  return `reemail couldn't read this email (${reason.trim().replace(/\.+$/, '')}), so it is shown as it arrived.`;
}

// ───────────── reading a message ─────────────

interface Part { filename: string; contentType: string; size: number; related: boolean; contentId: string | null; chunks: Buffer[] }

interface Parts {
  parser: MailParser;
  headerLines: HeaderLines;
  text: string | undefined;
  /** The HTML version; null when there is none (an empty HTML part counts as none). */
  html: string | null;
  /** Every attachment, inline parts included, in the order they appear in the message. */
  attachments: Part[];
}

/** Streams the message through the parser. Attachment contents are kept only when `keepContent` is set. */
async function readParts(source: Buffer, keepContent: boolean): Promise<Parts> {
  const parser = new MailParser({ skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true, skipTextLinks: true });
  const attachments: Part[] = [];
  let text: string | undefined;
  let html: string | undefined;
  let headerLines: HeaderLines | undefined;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const settle = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) reject(err); else resolve();
    };
    parser.on('error', (err: Error) => settle(err));
    parser.on('headers', () => { headerLines = parser.headerLines || undefined; });
    parser.on('data', (data: AttachmentStream | MessageText) => {
      if (data.type === 'text') {
        if (typeof data.text === 'string') text = data.text;
        if (typeof data.html === 'string') html = data.html;
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      data.content.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (keepContent) chunks.push(chunk);
      });
      data.content.on('end', () => {
        attachments.push({
          // MIME parts often carry no file name (calendar invites, forwarded mail): show the type instead.
          filename: data.filename ?? data.contentType, contentType: data.contentType, size,
          // Inline images that the HTML points at (logos, signatures) are part of the layout, not attachments.
          related: data.related === true, contentId: data.cid ?? null, chunks,
        });
        // The parser waits for this before it continues; the type allows null for an already released part.
        if (data.release) data.release();
      });
    });
    parser.on('end', () => settle());
    parser.end(source);
  });

  if (!headerLines) throw new Error('the message has no headers');
  return { parser, headerLines, text, html: html !== undefined && html.trim() !== '' ? html : null, attachments };
}

export async function parseMessage(source: Buffer): Promise<ParsedMessage> {
  const { parser, headerLines, text, html, attachments } = await readParts(source, false);
  const from = firstAddress(parser.from) ?? firstAddress(headerAddress(parser, 'sender'));

  const subject = (parser.subject ?? '').trim();
  const plain = bodyOf(text, html);
  // In a forward the quoted part is the message, so nothing is stripped.
  const bodyText = capText(hasForwardPrefix(subject) ? plain : stripQuoted(plain));

  return {
    messageId: parser.messageId ? unbracket(parser.messageId) : syntheticMessageId(source),
    inReplyTo: parser.inReplyTo ? unbracket(parser.inReplyTo) : null,
    references: referencesOf(parser.references),
    subject,
    // No From and no Sender: the message is kept, with no sender, and says so.
    from: from === undefined ? { name: '', email: '' } : from,
    replyTo: parser.replyTo ? addresses(parser.replyTo) : null,
    to: addresses(parser.to),
    cc: addresses(parser.cc),
    date: dateHeader(headerLines),
    bodyText,
    snippet: makeSnippet(bodyText),
    attachments: attachments.filter(a => !a.related).map(a => ({ filename: a.filename, contentType: a.contentType, size: a.size })),
    problem: from === undefined ? NO_SENDER : null,
    hasHtml: html !== null,
  };
}

/**
 * parseMessage, except that it never fails because of the message itself: one the parser cannot read is kept as it
 * arrived (its raw source as the body, with what can be read of its headers) and says so in `problem`.
 * `unreadable` is told why, so the caller can log it.
 */
export async function readMessage(source: Buffer, unreadable: (reason: string) => void): Promise<ParsedMessage> {
  try {
    return await parseMessage(source);
  } catch (err) {
    // Whatever stopped the parser, the message is stored so that it can be seen; the reason is logged and shown.
    const reason = err instanceof Error ? err.message : String(err);
    unreadable(reason);
    return asArrived(source, reason);
  }
}

/** The message as it arrived: Subject, From, Date and Message-ID from its header block when they can be read, else empty. */
function asArrived(source: Buffer, reason: string): ParsedMessage {
  const raw = source.toString('utf8').replace(/\r\n?/g, '\n').replace(MARKERS, '');
  const end = raw.indexOf('\n\n');
  const headers = rawHeaders(end === -1 ? raw : raw.slice(0, end));
  const messageId = headers.get('message-id');
  const date = headers.get('date');
  const ms = date === undefined ? NaN : new Date(date).getTime();
  const bodyText = capText(raw);
  return {
    messageId: messageId !== undefined && unbracket(messageId) !== '' ? unbracket(messageId) : syntheticMessageId(source),
    inReplyTo: null,
    references: [],
    subject: headers.get('subject') ?? '',
    from: rawPerson(headers.get('from')),
    replyTo: null,
    to: [],
    cc: [],
    date: Number.isNaN(ms) ? null : ms,
    bodyText,
    snippet: makeSnippet(end === -1 ? '' : raw.slice(end + 2)),
    attachments: [],
    problem: unreadableProblem(reason),
    hasHtml: false,
  };
}

/** Header fields by lower-case name (the first of each), unfolded. */
function rawHeaders(block: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of block.replace(/\n[ \t]+/g, ' ').split('\n')) {
    const m = /^([!-9;-~]+)[ \t]*:(.*)$/.exec(line);
    if (m && !out.has(m[1]!.toLowerCase())) out.set(m[1]!.toLowerCase(), m[2]!.trim());
  }
  return out;
}

/** "Name <address>" or a bare address; no readable address gives an empty sender, as for mail with no From. */
function rawPerson(value: string | undefined): Person {
  if (value === undefined) return { name: '', email: '' };
  const angle = /^(.*?)<([^<>\s]+@[^<>\s]+)>/.exec(value);
  if (angle) return toPerson(angle[1], angle[2]!);
  const bare = /[^<>\s",;]+@[^<>\s",;]+/.exec(value);
  return bare ? toPerson(undefined, bare[0]) : { name: '', email: '' };
}

// ───────────── the whole message, for attachments, "view as sent" and forwards ─────────────

export interface FullAttachment {
  filename: string;
  contentType: string;
  content: Buffer;
  /** An inline part the HTML shows (a logo, a signature image): not listed among the message's attachments. */
  related: boolean;
  /** Content-ID without angle brackets (what `cid:` urls in the HTML name), or null when the part has none. */
  contentId: string | null;
}

export interface FullMessage {
  /** The body as stored (links as markers) but whole: nothing quoted is cut and there is no size cap. */
  text: string;
  /** The HTML version, or null when the message has none. */
  html: string | null;
  /**
   * Every attachment with its contents, inline parts included (marked `related`). The ones that are not related are,
   * in order, the message's `attachments` from parseMessage, so attachment n is the nth of them.
   */
  attachments: FullAttachment[];
}

export async function parseFull(source: Buffer): Promise<FullMessage> {
  const { text, html, attachments } = await readParts(source, true);
  return {
    text: bodyOf(text, html),
    html,
    attachments: attachments.map(a => ({
      filename: a.filename, contentType: a.contentType, content: Buffer.concat(a.chunks), related: a.related, contentId: a.contentId,
    })),
  };
}

// ───────────── addresses ─────────────

function headerAddress(parser: MailParser, key: string): AddressObject | undefined {
  if (!parser.headers) return undefined;
  const value = parser.headers.get(key);
  if (value && typeof value === 'object' && 'value' in value && Array.isArray(value.value)) return value as AddressObject;
  return undefined;
}

function flatten(list: EmailAddress[]): EmailAddress[] {
  return list.flatMap(a => (a.group ? flatten(a.group) : [a]));
}

/** Address entries without an address (an empty "undisclosed-recipients:;" group) are left out. */
export function addresses(value: AddressObject | AddressObject[] | undefined): Person[] {
  if (!value) return [];
  const objects = Array.isArray(value) ? value : [value];
  return objects.flatMap(o => flatten(o.value)).filter(a => a.address).map(a => toPerson(a.name, a.address!));
}

function firstAddress(value: AddressObject | undefined): Person | undefined {
  return addresses(value)[0];
}

/** A display name, or the part of the address before the @ when there is none. */
export function toPerson(name: string | undefined, email: string): Person {
  const clean = (name ?? '').replace(/\s+/g, ' ').trim().replace(/^["']+|["']+$/g, '');
  return { name: clean || email.split('@')[0]!, email: email.trim() };
}

// ───────────── ids and dates ─────────────

export function unbracket(id: string): string {
  return id.trim().replace(/^<+/, '').replace(/>+$/, '');
}

function referencesOf(value: string | string[] | undefined): string[] {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map(unbracket).filter(id => id !== '');
}

/** Message-ID is optional (RFC 5322 says SHOULD), so mail without one gets an id from a hash of its source. */
function syntheticMessageId(source: Buffer): string {
  return 'reemail-' + createHash('sha256').update(source).digest('hex').slice(0, 32) + '@local';
}

function dateHeader(lines: HeaderLines): number | null {
  const line = lines.find(l => l.key === 'date');
  if (!line) return null;
  const value = line.line.replace(/^date\s*:/i, '').replace(/\s+/g, ' ').trim();
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

// ───────────── body text ─────────────

const LINK_OPEN = '\uE000';
const LINK_MID = '\uE001';
const LINK_CLOSE = '\uE002';
const MARKERS = /[\uE000-\uE002]/g;
/** A whole link: its text, then its url. */
const LINK = /\uE000([^\uE000-\uE002]*)\uE001([^\uE000-\uE002]*)\uE002/g;

/** The body as plain text: from the HTML version when there is one, else the text version. Not cut or capped. */
function bodyOf(text: string | undefined, html: string | null): string {
  // A message with neither (only attachments) has no body text.
  return html !== null ? htmlToStoredText(html) : tidy(wholeLinks(stripInvisible((text ?? '').replace(MARKERS, ''))));
}

/** HTML turned into the plain text reemail stores (links as markers, invisible noise gone, tidy line breaks). */
export function htmlToStoredText(html: string): string {
  return tidy(wholeLinks(stripInvisible(htmlToPlain(html))));
}

interface StandIns { open: string; mid: string; close: string }
type BlockTextBuilder = Parameters<FormatCallback>[2];

/**
 * The HTML as plain text with links kept. The link formatter writes stand-ins that carry a random nonce, so the email
 * cannot contain them; marker characters that do come from the email (also as entities such as &#xE000;, anywhere,
 * <pre> included) are dropped from the result, and then the stand-ins become the markers.
 */
export function htmlToPlain(html: string): string {
  const nonce = randomBytes(8).toString('hex');
  const stand: StandIns = { open: `\uE003${nonce}\uE003`, mid: `\uE004${nonce}\uE004`, close: `\uE005${nonce}\uE005` };
  const text = convert(html, {
    wordwrap: false,
    limits: { maxInputLength: 2_000_000 },
    formatters: { reemailLink: linkFormatter(stand), reemailCell: formatCell },
    selectors: [
      { selector: 'a', format: 'reemailLink' },
      { selector: 'img', format: 'skip' },
      { selector: 'h1', options: { uppercase: false } },
      { selector: 'h2', options: { uppercase: false } },
      { selector: 'h3', options: { uppercase: false } },
      { selector: 'h4', options: { uppercase: false } },
      { selector: 'h5', options: { uppercase: false } },
      { selector: 'h6', options: { uppercase: false } },
      { selector: 'table', options: { uppercaseHeaderCells: false } },
      // Mail is laid out with tables: each row on its own line and a space between cells, so neighbouring text is not run together.
      { selector: 'tr', format: 'block', options: { leadingLineBreaks: 1, trailingLineBreaks: 1 } },
      { selector: 'td', format: 'reemailCell' },
      { selector: 'th', format: 'reemailCell' },
    ],
  });
  return text.replace(MARKERS, '').replaceAll(stand.open, LINK_OPEN).replaceAll(stand.mid, LINK_MID).replaceAll(stand.close, LINK_CLOSE);
}

/** An http:, https: or mailto: link becomes a link around its text; any other link is just its text. */
function linkFormatter(stand: StandIns) {
  return (elem: DomNode, walk: RecursiveCallback, builder: BlockTextBuilder): void => {
    const href = linkUrlOrNull(elem);
    if (href === null || insideLink(elem)) {
      walk(elem.children, builder);
      return;
    }
    builder.addInline(stand.open, { noWordTransform: true });
    walk(elem.children, builder);
    builder.addInline(stand.mid + href + stand.close, { noWordTransform: true });
  };
}

/** A table cell: its text kept apart from its neighbours' by a space (one that collapses like any other). */
function formatCell(elem: DomNode, walk: RecursiveCallback, builder: BlockTextBuilder): void {
  builder.addInline(' ');
  walk(elem.children, builder);
  builder.addInline(' ');
}

/** The url a link points at when it is one the app may open (http:, https:, mailto:); null for any other link or none. */
function linkUrlOrNull(elem: DomNode): string | null {
  const raw: unknown = elem.attribs?.href;
  if (typeof raw !== 'string') return null;
  // As a browser reads an href: tabs and line breaks inside it are dropped. A space would split it into two words.
  const href = raw.replace(/[\t\n\r]/g, '').trim().replace(/ /g, '%20');
  return /^(https?:|mailto:)/i.test(href) ? href : null;
}

/** A link inside another link (broken HTML) is part of the outer one's text. */
function insideLink(elem: DomNode): boolean {
  for (let p = elem.parent; p !== undefined && p !== null; p = p.parent) {
    if (p.type === 'tag' && p.name === 'a' && linkUrlOrNull(p) !== null) return true;
  }
  return false;
}

/**
 * Every link marker whole and on one line: a link's text with its spaces and line breaks run together (a link around
 * a block, such as a button made of a table, spans lines), and its url as its text when it has none (a linked image).
 * Marker characters that are not part of a whole link are dropped, with the url of a link whose start was lost.
 */
function wholeLinks(text: string): string {
  const stray = (s: string) => s.replace(/\uE001[^\uE000-\uE002]*\uE002/g, '').replace(MARKERS, '');
  let out = '';
  let last = 0;
  for (const m of text.matchAll(LINK)) {
    const label = m[1]!.replace(/\s+/g, ' ').trim();
    out += stray(text.slice(last, m.index)) + LINK_OPEN + (label === '' ? m[2]! : label) + LINK_MID + m[2]! + LINK_CLOSE;
    last = m.index + m[0].length;
  }
  return out + stray(text.slice(last));
}

// Characters that show nothing. Newsletters pad their preview text with hundreds of them (one bank sends
// "&#847;&zwnj; " over and over), and they are noise in plain text.
const INVISIBLE = '\u034F\u200B\u200C\u2060\uFEFF\u00AD\u180E';
// A zero-width joiner is invisible too, except between two pictographs, where it joins them into one emoji (woman,
// joiner and laptop make one picture).
const LOOSE_JOINER = /(?<![\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\uFE0F])\u200D|\u200D(?!\p{Extended_Pictographic})/gu;
const INVISIBLE_RUN = new RegExp(`[ \\t\\u00A0]*(?:[${INVISIBLE}]+[ \\t\\u00A0]*)+`, 'g');

/**
 * Removes invisible characters. A run of them with spaces around it becomes one space (it held words apart); inside
 * a word it goes. A line of nothing else ends up blank, and tidy() removes it.
 */
function stripInvisible(text: string): string {
  return text.replace(LOOSE_JOINER, '\u200B').replace(INVISIBLE_RUN, run => (/[ \t\u00A0]/.test(run) ? ' ' : ''));
}

/** Unix line endings, no trailing spaces, at most one blank line in a row, no blank lines at either end. */
function tidy(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u00A0]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '');
}

// "On Mon, 1 Dec 2026, Alex <alex@example.com> wrote:" and its translations. The attribution often wraps
// onto a second or third line, so it is matched against up to three lines joined.
const ATTRIBUTION = [
  /^On\b[\s\S]{0,300}\b(wrote|writes):$/i,
  /^Am\b[\s\S]{0,300}\bschrieb[\s\S]{0,100}:$/i,
  /^Le\b[\s\S]{0,300}\ba écrit\s?:$/i,
  /^El\b[\s\S]{0,300}\bescribió:$/i,
  /^Op\b[\s\S]{0,300}\bschreef[\s\S]{0,100}:$/i,
  /^Il\b[\s\S]{0,300}\bha scritto:$/i,
  /^(Em|Na)\b[\s\S]{0,300}\bescreveu:$/i,
  /^Den\b[\s\S]{0,300}\bskrev[\s\S]{0,100}:$/i,
  /^[\s\S]{0,300}\s(skrev|kirjoitti|napisał\(a\)|napisał|написал\(а\)|написал):$/i,
];
const SEPARATOR = /^-{2,}\s*(Original Message|Ursprüngliche Nachricht|Message d'origine|Mensaje original|Messaggio originale|Oorspronkelijk bericht|Originalmeddelande|Mensagem original)\s*-{2,}$/i;
const OUTLOOK_FROM = /^\*?(From|Von|De|Van|Da|Från|Fra)\s*:\*?\s+\S/i;
// Outlook names the send time "Sent:" (Windows) or "Date:" (Mac). Forwards look the same, but carry a marker line above.
const OUTLOOK_NEXT = /^\*?(Sent|Date|Gesendet|Datum|Envoyé|Enviado|Fecha|Verzonden|Inviato|Data|Skickat|Sendt)\s*:\*?\s/i;
const FORWARD_MARKER = /^(-+\s*(Forwarded message|Weitergeleitete Nachricht|Message transféré|Mensaje reenviado|Messaggio inoltrato|Doorgestuurd bericht)\s*-+|Begin forwarded message:)$/i;
const UNDERSCORES = /^_{10,}$/;
// Outlook puts a rule above its header block: a line of underscores in plain text, of dashes once HTML is converted
// (with a blank line between the rule and the block).
const RULE = /^(_{10,}|-{10,})$/;

/**
 * Removes the quoted history from a reply: everything from the first attribution line ("On ... wrote:"),
 * "-----Original Message-----" separator or Outlook "From: ... Sent: ..." header block onward, then any
 * trailing block of lines quoted with ">". A marker with nothing written above it (bottom-posting) is
 * left alone, so the reply under it is not lost.
 */
export function stripQuoted(text: string): string {
  const lines = text.split('\n');
  const cut = quoteStart(lines);
  let kept = cut === -1 ? lines : lines.slice(0, cut);
  let end = kept.length;
  while (end > 0 && (kept[end - 1]!.trim() === '' || kept[end - 1]!.trimStart().startsWith('>'))) end--;
  // Only strip the trailing quote if something remains above it.
  if (end > 0) kept = kept.slice(0, end);
  return kept.join('\n').replace(/\n+$/, '');
}

function quoteStart(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line === '') continue;
    const hasTextAbove = lines.slice(0, i).some(l => l.trim() !== '' && !l.trimStart().startsWith('>'));
    if (!hasTextAbove) continue;
    if (SEPARATOR.test(line)) return i;
    if (UNDERSCORES.test(line) && OUTLOOK_FROM.test((lines[i + 1] ?? '').trim())) return i;
    if (OUTLOOK_FROM.test(line) && lines.slice(i + 1, i + 5).some(l => OUTLOOK_NEXT.test(l.trim())) && !forwardAbove(lines, i)) {
      const above = previousTextAt(lines, i);
      return above !== -1 && RULE.test(lines[above]!.trim()) ? above : i;
    }
    for (let span = 1; span <= 3 && i + span <= lines.length; span++) {
      const joined = lines.slice(i, i + span).map(l => l.trim()).join(' ');
      if (joined.length <= 400 && ATTRIBUTION.some(re => re.test(joined))) return i;
    }
  }
  return -1;
}

/** The index of the last line with text before line i, or -1 when there is none. */
function previousTextAt(lines: string[], i: number): number {
  for (let j = i - 1; j >= 0; j--) if (lines[j]!.trim() !== '') return j;
  return -1;
}

function forwardAbove(lines: string[], i: number): boolean {
  const above = previousTextAt(lines, i);
  return above !== -1 && FORWARD_MARKER.test(lines[above]!.trim());
}

/** Cuts text to BODY_CAP_BYTES of UTF-8 without splitting a character or a link. */
export function capText(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= BODY_CAP_BYTES) return text;
  const cut = bytes.subarray(0, BODY_CAP_BYTES).toString('utf8').replace(/\uFFFD+$/, '');
  // A link cut in half would show its marker characters: end before it instead.
  const open = cut.lastIndexOf(LINK_OPEN);
  return open !== -1 && !cut.includes(LINK_CLOSE, open) ? cut.slice(0, open) : cut;
}

/** About SNIPPET_CHARS of the text on one line, with links as their text only. */
export function makeSnippet(text: string): string {
  const flat = text.replace(LINK, '$1').replace(MARKERS, '').replace(/\s+/g, ' ').trim();
  if (flat.length <= SNIPPET_CHARS) return flat;
  const cut = flat.slice(0, SNIPPET_CHARS);
  const space = cut.lastIndexOf(' ');
  return (space > SNIPPET_CHARS * 0.75 ? cut.slice(0, space) : cut).trimEnd();
}
