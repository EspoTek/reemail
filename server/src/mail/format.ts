// How outgoing mail is laid out: as Gmail lays it out. What the user writes arrives as HTML from the rich editor,
// is sanitized and normalized into email-safe Gmail markup (inside <div dir="ltr">, bare links made clickable, inline
// uploaded images rewritten to cid: parts), and paired with a plain-text version derived from the same HTML. A reply
// quotes the email it answers below an "On ... wrote:" line, and a forward carries the forwarded email as it looked,
// below Gmail's "Forwarded message" header.
import { parseDocument } from 'htmlparser2';
import type { ChildNode, Element } from 'domhandler';
import type { Person } from '../types.ts';
import { htmlToStoredText } from './parse.ts';

/** An email's text and HTML versions. */
export interface Body { text: string; html: string }

/** What the user wrote, sanitized and ready to render into HTML (with cid: urls for inline images) and plain text. */
export interface PreparedWritten {
  /** Upload ids referenced by inline <img src="/api/uploads/<id>"> tags, unique and in order of appearance. */
  inlineUploadIds: string[];
  /** True when the draft has no visible text and no images. */
  empty: boolean;
  /** Plain text with link markers (U+E000 text U+E001 url U+E002), for reemail's stored message body. */
  shownText: string;
  /** Plain text without markers (links as "label <url>"), for the SMTP text/plain part. */
  plainText: string;
  /** Gmail-ready HTML (<div dir="ltr">...</div>), rewriting each inline upload id to its Content-ID. */
  toHtml(cidForUpload: (uploadId: string) => string): string;
}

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
const BLOCKQUOTE_STYLE = 'margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex';
const BLOCKQUOTE_OPEN = `<blockquote class="gmail_quote" style="${BLOCKQUOTE_STYLE}">`;

const NO_INLINE = (id: string): never => { throw new Error(`reemail: unexpected inline upload ${id}`); };

/** What the user wrote, by itself: a new email. */
export function writtenBody(written: PreparedWritten, cidForUpload: (id: string) => string = NO_INLINE): Body {
  return { text: written.plainText, html: written.toHtml(cidForUpload) };
}

/** A reply: what the user wrote, then the email it answers, quoted under "On <date>, <sender> wrote:". */
export function replyBody(
  written: PreparedWritten,
  original: Original,
  timeZone: string,
  cidForUpload: (id: string) => string = NO_INLINE,
): Body {
  const when = gmailDate(original.date, timeZone);
  const quoted = plainLinks(original.text).split('\n').map(line => (line === '' ? '>' : `> ${line}`)).join('\n');
  const lead = written.plainText === '' ? '' : `${written.plainText}\n\n`;
  return {
    text: `${lead}On ${when}, ${senderText(original.from)} wrote:\n\n${quoted}\n`,
    html: `${written.toHtml(cidForUpload)}<br>${QUOTE_OPEN}${ATTR_OPEN}On ${esc(when)}, ${senderHtml(original.from, false)} wrote:<br></div>` +
      `${BLOCKQUOTE_OPEN}${originalHtml(original)}</blockquote></div>`,
  };
}

/** A forward: what the user wrote (perhaps nothing), then the forwarded email under Gmail's header naming who, when and what. */
export function forwardBody(
  written: PreparedWritten,
  original: Original,
  timeZone: string,
  cidForUpload: (id: string) => string = NO_INLINE,
): Body {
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
  const lead = written.plainText === '' ? '' : `${written.plainText}\n\n`;
  return {
    text: `${lead}${header}\n\n${plainLinks(original.text)}`,
    html: `${written.toHtml(cidForUpload)}<br>${QUOTE_OPEN}${ATTR_OPEN}${headerHtml}</div><br><br>${originalHtml(original)}</div>`,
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

// ───────────── sanitizing and normalizing what the user wrote ─────────────

const DROPPED_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'applet', 'form', 'input', 'button', 'textarea',
  'select', 'option', 'meta', 'link', 'head', 'title', 'svg', 'math', 'template', 'noscript',
  'canvas', 'audio', 'video', 'source', 'track',
]);

const ALLOWED_TAGS = new Set([
  'div', 'p', 'br', 'hr', 'blockquote', 'pre', 'code',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'span', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'sub', 'sup',
  'ul', 'ol', 'li', 'a', 'img',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
]);

const VOID_TAGS = new Set(['br', 'hr', 'img']);
const DIR_TAGS = new Set(['div', 'p', 'blockquote', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table']);
const ALIGN_TAGS = new Set(['div', 'p', 'td', 'th', 'tr', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const VALIGN_TAGS = new Set(['td', 'th', 'tr']);
const FONT_SIZE_MAP: Record<string, string> = {
  '1': 'x-small', '2': 'small', '3': 'medium', '4': 'large', '5': 'x-large', '6': 'xx-large', '7': '36px',
};

const UPLOAD_SRC = /^\/api\/uploads\/([A-Za-z0-9_-]{1,128})$/;
const EXTERNAL_IMG_SRC = /^https?:\/\/[^\s<>"]+$/i;
const SAFE_LINK_HREF = /^(https?:|mailto:)/i;
const SAFE_DIR = /^(ltr|rtl|auto)$/i;
const SAFE_ALIGN = /^(left|center|right|justify)$/i;
const SAFE_VALIGN = /^(top|middle|bottom|baseline)$/i;

type Chunk = string | { uploadId: string; restAttrs: string };

interface WalkCtx {
  inLink: boolean;
  inCode: boolean;
  inlineIds: string[];
  inlineSeen: Set<string>;
  hasExternalImg: boolean;
}

/**
 * Sanitizes HTML from the rich editor into clean, email-safe Gmail markup, collecting any inline upload ids
 * referenced as <img src="/api/uploads/<id>"> and deriving the matching plain-text representations.
 */
export function prepareWritten(rawHtml: string): PreparedWritten {
  const doc = parseDocument(rawHtml);
  const ctx: WalkCtx = { inLink: false, inCode: false, inlineIds: [], inlineSeen: new Set(), hasExternalImg: false };
  const chunks: Chunk[] = [];
  for (const child of doc.children) walkNode(child, ctx, chunks);

  const previewBody = renderChunks(chunks, id => `inline:${id}`);
  const shownText = htmlToStoredText(previewBody);
  const plainText = plainLinks(shownText);
  const empty = shownText === '' && ctx.inlineIds.length === 0 && !ctx.hasExternalImg;

  return {
    inlineUploadIds: ctx.inlineIds,
    empty,
    shownText,
    plainText,
    toHtml: (cidForUpload) => {
      if (empty) return '<div dir="ltr"><br></div>';
      const inner = renderChunks(chunks, cidForUpload);
      return `<div dir="ltr">${inner}</div>`;
    },
  };
}

function renderChunks(chunks: Chunk[], cidForUpload: (id: string) => string): string {
  let out = '';
  for (const c of chunks) {
    out += typeof c === 'string' ? c : `<img src="cid:${esc(cidForUpload(c.uploadId))}"${c.restAttrs}>`;
  }
  return out;
}

function walkNode(node: ChildNode, ctx: WalkCtx, out: Chunk[]): void {
  if (node.type === 'text') {
    const raw = node.data;
    if (raw === '') return;
    out.push(ctx.inLink || ctx.inCode ? escText(raw) : autoLinkText(raw));
    return;
  }
  if (node.type !== 'tag') return;
  const el = node as Element;
  const tag = el.name.toLowerCase();
  if (DROPPED_TAGS.has(tag)) return;

  if (tag === 'font') {
    const styles: string[] = [];
    const face = el.attribs['face'];
    if (face !== undefined) {
      const clean = cleanCssValue('font-family', face);
      if (clean !== null) styles.push(`font-family:${clean}`);
    }
    const size = el.attribs['size'];
    if (size !== undefined && FONT_SIZE_MAP[size.trim()] !== undefined) {
      styles.push(`font-size:${FONT_SIZE_MAP[size.trim()]}`);
    }
    const color = el.attribs['color'];
    if (color !== undefined) {
      const clean = cleanCssValue('color', color);
      if (clean !== null) styles.push(`color:${clean}`);
    }
    const extra = sanitizeStyle(el.attribs['style']);
    if (extra !== '') styles.push(extra);
    if (styles.length === 0) {
      for (const child of el.children) walkNode(child, ctx, out);
      return;
    }
    out.push(`<span style="${esc(styles.join(';'))}">`);
    for (const child of el.children) walkNode(child, ctx, out);
    out.push('</span>');
    return;
  }

  if (!ALLOWED_TAGS.has(tag)) {
    for (const child of el.children) walkNode(child, ctx, out);
    return;
  }

  if (tag === 'img') {
    emitImg(el, ctx, out);
    return;
  }

  if (tag === 'a') {
    const href = cleanHref(el.attribs['href']);
    if (href === null || ctx.inLink) {
      for (const child of el.children) walkNode(child, ctx, out);
      return;
    }
    const style = sanitizeStyle(el.attribs['style']);
    out.push(`<a href="${esc(href)}"${style === '' ? '' : ` style="${esc(style)}"`}>`);
    const nextCtx: WalkCtx = { ...ctx, inLink: true };
    for (const child of el.children) walkNode(child, nextCtx, out);
    out.push('</a>');
    return;
  }

  const attrs = sanitizeAttrs(tag, el);
  if (tag === 'span' && attrs === '') {
    for (const child of el.children) walkNode(child, ctx, out);
    return;
  }
  if (VOID_TAGS.has(tag)) {
    out.push(`<${tag}${attrs}>`);
    return;
  }
  const childCtx: WalkCtx = tag === 'code' || tag === 'pre' ? { ...ctx, inCode: true } : ctx;
  out.push(`<${tag}${attrs}>`);
  for (const child of el.children) walkNode(child, childCtx, out);
  out.push(`</${tag}>`);
}

function emitImg(el: Element, ctx: WalkCtx, out: Chunk[]): void {
  const src = (el.attribs['src'] ?? '').trim();
  const restAttrs = imgRestAttrs(el);
  const upload = src.match(UPLOAD_SRC);
  if (upload !== null) {
    const id = upload[1]!;
    if (!ctx.inlineSeen.has(id)) {
      ctx.inlineSeen.add(id);
      ctx.inlineIds.push(id);
    }
    out.push({ uploadId: id, restAttrs });
    return;
  }
  if (EXTERNAL_IMG_SRC.test(src)) {
    ctx.hasExternalImg = true;
    out.push(`<img src="${esc(src)}"${restAttrs}>`);
  }
}

function imgRestAttrs(el: Element): string {
  let attrs = '';
  const alt = el.attribs['alt'];
  if (alt !== undefined) attrs += ` alt="${esc(alt.slice(0, 500))}"`;
  const w = positiveInt(el.attribs['width'], 4000);
  if (w !== null) attrs += ` width="${w}"`;
  const h = positiveInt(el.attribs['height'], 4000);
  if (h !== null) attrs += ` height="${h}"`;
  const style = sanitizeStyle(el.attribs['style']);
  if (style !== '') attrs += ` style="${esc(style)}"`;
  return attrs;
}

function sanitizeAttrs(tag: string, el: Element): string {
  let out = '';
  let style = sanitizeStyle(el.attribs['style']);
  if (tag === 'blockquote' && !/(?:^|;)border(?:-left)?:/i.test(style)) {
    style = style === '' ? BLOCKQUOTE_STYLE : `${BLOCKQUOTE_STYLE};${style}`;
  }
  if (DIR_TAGS.has(tag)) {
    const dir = el.attribs['dir']?.trim();
    if (dir !== undefined && SAFE_DIR.test(dir)) out += ` dir="${dir.toLowerCase()}"`;
  }
  if (ALIGN_TAGS.has(tag)) {
    const align = el.attribs['align']?.trim();
    if (align !== undefined && SAFE_ALIGN.test(align)) out += ` align="${align.toLowerCase()}"`;
  }
  if (VALIGN_TAGS.has(tag)) {
    const valign = el.attribs['valign']?.trim();
    if (valign !== undefined && SAFE_VALIGN.test(valign)) out += ` valign="${valign.toLowerCase()}"`;
  }
  if (tag === 'td' || tag === 'th') {
    const cs = positiveInt(el.attribs['colspan'], 100);
    const rs = positiveInt(el.attribs['rowspan'], 100);
    if (cs !== null) out += ` colspan="${cs}"`;
    if (rs !== null) out += ` rowspan="${rs}"`;
  }
  if (tag === 'table') {
    for (const k of ['border', 'cellpadding', 'cellspacing'] as const) {
      const n = nonNegativeInt(el.attribs[k], 50);
      if (n !== null) out += ` ${k}="${n}"`;
    }
  }
  if (tag === 'ol') {
    const start = positiveInt(el.attribs['start'], 10_000);
    if (start !== null) out += ` start="${start}"`;
  }
  if (style !== '') out += ` style="${esc(style)}"`;
  return out;
}

function positiveInt(raw: string | undefined, max: number): number | null {
  if (raw === undefined || !/^\d{1,5}$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return n >= 1 && n <= max ? n : null;
}

function nonNegativeInt(raw: string | undefined, max: number): number | null {
  if (raw === undefined || !/^\d{1,4}$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return n >= 0 && n <= max ? n : null;
}

function cleanHref(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const href = raw.replace(/[\t\n\r]/g, '').trim().replace(/ /g, '%20');
  return SAFE_LINK_HREF.test(href) ? href : null;
}

// ───────────── CSS inline style allowlist ─────────────

const SAFE_COLOR = /^(?:transparent|#[0-9a-f]{3}|#[0-9a-f]{6}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)|rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0|1|0?\.\d+)\s*\)|[a-z]{3,24})$/i;
const SAFE_LENGTH_TOKEN = /^(?:0|auto|-?\d+(?:\.\d+)?(?:px|pt|em|rem|ex|ch|%))$/i;
const SAFE_BORDER_STYLE = /^(?:none|solid|dashed|dotted|double)$/i;
const FORBIDDEN_CSS = /url\s*\(|expression\s*\(|@import|javascript:|behavior:|binding|\/\*|\*\/|[\\<>]/i;

function sanitizeStyle(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') return '';
  const kept: string[] = [];
  for (const part of raw.split(';')) {
    const colon = part.indexOf(':');
    if (colon === -1) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (prop === '' || val === '') continue;
    const clean = cleanCssValue(prop, val);
    if (clean !== null) kept.push(`${prop}:${clean}`);
  }
  return kept.join(';');
}

function cleanCssValue(prop: string, raw: string): string | null {
  const val = raw.replace(/\s*!important\s*$/i, '').replace(/\s+/g, ' ').trim();
  if (val === '' || val.length > 200 || FORBIDDEN_CSS.test(val)) return null;
  switch (prop) {
    case 'font-family':
      return /^[a-zA-Z0-9\s,"'-]+$/.test(val) ? val : null;
    case 'font-size':
      return /^(?:\d+(?:\.\d+)?(?:px|pt|em|rem|%)|xx-small|x-small|small|medium|large|x-large|xx-large|smaller|larger)$/i.test(val) ? val : null;
    case 'font-weight':
      return /^(?:normal|bold|bolder|lighter|[1-9]00)$/i.test(val) ? val : null;
    case 'font-style':
      return /^(?:normal|italic|oblique)$/i.test(val) ? val : null;
    case 'text-decoration':
    case 'text-decoration-line':
      return /^(?:none|(?:underline|line-through|overline)(?:\s+(?:underline|line-through|overline))*)$/i.test(val) ? val : null;
    case 'color':
    case 'background-color':
      return SAFE_COLOR.test(val) ? val : null;
    case 'text-align':
      return /^(?:left|center|right|justify|start|end)$/i.test(val) ? val : null;
    case 'vertical-align':
      return /^(?:baseline|top|middle|bottom|sub|super|text-top|text-bottom)$/i.test(val) ? val : null;
    case 'white-space':
      return /^(?:normal|nowrap|pre|pre-wrap|pre-line)$/i.test(val) ? val : null;
    case 'list-style-type':
      return /^(?:disc|circle|square|decimal|lower-alpha|upper-alpha|lower-roman|upper-roman|none)$/i.test(val) ? val : null;
    case 'border-collapse':
      return /^(?:collapse|separate)$/i.test(val) ? val : null;
    case 'margin':
    case 'padding': {
      const tokens = val.split(' ');
      return tokens.length >= 1 && tokens.length <= 4 && tokens.every(t => SAFE_LENGTH_TOKEN.test(t)) ? val : null;
    }
    case 'margin-left':
    case 'margin-right':
    case 'margin-top':
    case 'margin-bottom':
    case 'padding-left':
    case 'padding-right':
    case 'padding-top':
    case 'padding-bottom':
    case 'width':
    case 'max-width':
    case 'height':
      return SAFE_LENGTH_TOKEN.test(val) ? val : null;
    case 'border':
    case 'border-left':
    case 'border-right':
    case 'border-top':
    case 'border-bottom':
      return cleanBorder(val);
    default:
      return null;
  }
}

function cleanBorder(val: string): string | null {
  if (/^(?:0|none)$/i.test(val)) return val.toLowerCase();
  // Match "<width> <style> <color>" where color may contain spaces like "rgb(204, 204, 204)".
  const m = /^(\d+(?:\.\d+)?(?:px|pt|em|rem)|thin|medium|thick)\s+([a-z]+)(?:\s+(.+))?$/i.exec(val);
  if (m === null || !SAFE_BORDER_STYLE.test(m[2]!)) return null;
  if (m[3] !== undefined && !SAFE_COLOR.test(m[3].trim())) return null;
  return m[3] === undefined ? `${m[1]} ${m[2]!.toLowerCase()}` : `${m[1]} ${m[2]!.toLowerCase()} ${m[3].trim()}`;
}

// ───────────── auto-linking bare addresses in text nodes ─────────────

// A web address (with its scheme, or starting www.) or an email address.
const LINKABLE = /\b(?:https?:\/\/|www\.)[^\s<>"]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/gi;

function autoLinkText(text: string): string {
  let out = '';
  let at = 0;
  for (const m of text.matchAll(LINKABLE)) {
    const found = trimLinkEnd(m[0]);
    const href = found.includes('@') && !/^(https?:\/\/|www\.)/i.test(found) ? `mailto:${found}`
      : /^www\./i.test(found) ? `http://${found}` : found;
    out += escText(text.slice(at, m.index)) + `<a href="${esc(href)}">${esc(found)}</a>`;
    at = m.index + found.length;
  }
  return out + escText(text.slice(at));
}

function lineHtml(line: string): string {
  // Two spaces in a row would show as one: every second one is a no-break space, and so is one starting the line.
  return autoLinkText(line).replace(/ {2}/g, ' &nbsp;').replace(/^ /, '&nbsp;');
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

const LINK = /\uE000([^\uE000-\uE002]*)\uE001([^\uE000-\uE002]*)\uE002/g;

/** Text made safe to put in HTML, attribute values included. */
export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Escapes text nodes and writes non-breaking spaces as &nbsp; so spacing survives every mail client. */
function escText(s: string): string {
  return esc(s).replace(/\u00A0/g, '&nbsp;');
}
