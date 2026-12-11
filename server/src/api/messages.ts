// An email's attachments, the email as it was sent (its HTML), and its original (its source, with the mail server's
// SPF, DKIM and DMARC results). All fetch the message's source from the mail server (read-only) and serve the sender's
// content with headers that keep it from running anything. Auth: scope 'full'.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import parseAuthHeader from 'mailauth/lib/parse-dkim-headers.js';
import type { Ctx } from '../context.ts';
import { authOf } from '../auth/guard.ts';
import { HttpError } from '../http/errors.ts';
import { esc } from '../mail/format.ts';
import { parseFull } from '../mail/parse.ts';
import type { FullAttachment, FullMessage } from '../mail/parse.ts';
import { OPENS_IN_BROWSER } from '../state/views.ts';
import { ErrorSchema, jsonSchema } from './schemas.ts';

/** A stored message's id, or the ref of one found on a mail server (FoundView), which is longer. */
const MessageParam = z.strictObject({ id: z.string().min(1).max(4096) });
const AttachmentParams = MessageParam.extend({ n: z.string().regex(/^\d{1,4}$/).describe('The attachment\'s index in the message\'s `attachments`.') });
const AttachmentQuery = z.strictObject({ download: z.literal('1').optional().describe('Always download, even a file the browser could show.') });

/**
 * The email's own HTML may show images and styles from anywhere (the owner asked for images), but never run anything.
 * It is same-origin with the app (allow-same-origin) so the app can scroll it with the keyboard and hear keys pressed
 * in it; with no scripts allowed in it, that gives the email itself nothing.
 */
export const AS_SENT_CSP = "sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox; script-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'";

/** How long the last message fetched is kept, so its thumbnails and files are one fetch from the mail server, not one each. */
const RECENT_MS = 60_000;

export function messageRoutes(app: FastifyInstance, ctx: Ctx): void {
  const error = jsonSchema(ErrorSchema, 'output');
  const unavailable = 'Fetched from the mail server: 404 when the email is not there any more, 409 when it is not on the server yet (a reply just sent), 503 when its account is not connected right now.';

  // The last message fetched, its source and (once asked for) its parse. Requests that arrive together, like an email's
  // image thumbnails, share one fetch; a fetch that fails is forgotten at once.
  let recent: { key: string; at: number; source: Promise<Buffer>; full: Promise<FullMessage> | null } | null = null;
  function recentFor(userId: string, id: string) {
    const key = `${userId}\0${id}`;
    if (recent !== null && recent.key === key && Date.now() - recent.at < RECENT_MS) return recent;
    const entry = { key, at: Date.now(), source: ctx.engine.fetchSource(userId, id), full: null as Promise<FullMessage> | null };
    entry.source.catch(() => { if (recent === entry) recent = null; });
    recent = entry;
    return entry;
  }
  const sourceOf = (userId: string, id: string) => recentFor(userId, id).source;
  function fullOf(userId: string, id: string): Promise<FullMessage> {
    const entry = recentFor(userId, id);
    if (entry.full === null) {
      const full = entry.source.then(parseFull);
      full.catch(() => { if (recent === entry) recent = null; });
      entry.full = full;
    }
    return entry.full;
  }

  app.get('/api/messages/:id/original', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'An email\'s original',
      description: `A complete HTML page of the email's source as the mail server holds it, headers and all, under the SPF, DKIM and DMARC results its mail server recorded (its topmost Authentication-Results header; none when it has none). ${unavailable}`,
      params: jsonSchema(MessageParam),
      response: { '4xx': error, '5xx': error },
    },
  }, async (request, reply) => {
    const { id } = request.params as z.infer<typeof MessageParam>;
    const source = await sourceOf(authOf(request).userId, id);
    return reply
      .header('content-type', 'text/html; charset=utf-8')
      .header('content-security-policy', AS_SENT_CSP)
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
      .header('cache-control', 'no-transform')
      .send(originalPage(source));
  });

  app.get('/api/messages/:id/attachments/:n', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'One attachment of an email',
      description: `The file itself. PDFs, PNG, JPEG, GIF and WebP images and plain text open in the browser unless ?download=1; anything else downloads. ${unavailable}`,
      params: jsonSchema(AttachmentParams),
      querystring: jsonSchema(AttachmentQuery),
      response: { '4xx': error, '5xx': error },
    },
  }, async (request, reply) => {
    const { id, n } = request.params as z.infer<typeof AttachmentParams>;
    const { download } = request.query as z.infer<typeof AttachmentQuery>;
    const full = await fullOf(authOf(request).userId, id);
    // Attachment n is the nth one listed (inline images the HTML shows are not listed).
    const attachment = full.attachments.filter(a => !a.related)[Number(n)];
    if (attachment === undefined) throw new HttpError(404, `This email has no attachment number ${n}.`);
    const inline = download === undefined ? OPENS_IN_BROWSER.get(attachment.contentType.toLowerCase()) : undefined;
    reply.header('x-content-type-options', 'nosniff');
    if (inline === undefined) {
      reply.header('content-type', 'application/octet-stream');
      reply.header('content-disposition', disposition('attachment', attachment.filename));
    } else {
      reply.header('content-type', inline.type);
      reply.header('content-disposition', disposition('inline', attachment.filename));
      if (inline.sandbox) reply.header('content-security-policy', 'sandbox');
    }
    return reply.send(attachment.content);
  });

  app.get('/api/messages/:id/html', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'An email as it was sent',
      description: `A complete HTML page of the email's HTML version, with its inline images, sandboxed so that nothing in it runs. 404 when it has no HTML version. ${unavailable}`,
      params: jsonSchema(MessageParam),
      response: { '4xx': error, '5xx': error },
    },
  }, async (request, reply) => {
    const { id } = request.params as z.infer<typeof MessageParam>;
    const full = await fullOf(authOf(request).userId, id);
    if (full.html === null) throw new HttpError(404, 'This email has no HTML version.');
    return reply
      .header('content-type', 'text/html; charset=utf-8')
      .header('content-security-policy', AS_SENT_CSP)
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
      // A proxy must send the email as it is. Cloudflare's Email Address Obfuscation otherwise swaps every address in
      // it for "[email protected]" and a script to put it back, which the sandbox above never runs.
      .header('cache-control', 'no-transform')
      .send(asSentPage(full.html, full.attachments));
  });
}

/**
 * What a mail client puts under an email that leaves things to it, as Gmail does: Arial at 14px in Gmail's text grey
 * on white, Gmail's link blue, its quote rule, and a monospace font for code. A browser's own defaults (Times, no
 * margin to speak of) make an email that sets little itself, like a GitHub notification, look broken. Every rule here
 * has the lowest specificity there is, so anything the email sets itself, in a style tag or inline, wins.
 */
export const AS_SENT_STYLE = ':where(body){margin:0;padding:16px 20px;background:#fff;color:#222;font:14px/1.45 Arial,Helvetica,sans-serif}' +
  ':where(a){color:#15c}' +
  ':where(pre,code,kbd,samp,tt){font-family:Menlo,Consolas,"Courier New",monospace;font-size:13px}' +
  ':where(pre){white-space:pre-wrap}' +
  ':where(blockquote){margin:0 0 0 .8ex;padding-left:1ex;border-left:1px solid #ccc}';

/**
 * The email's HTML as a complete page: `cid:` references to its own parts (inline images) become data: URLs, and links
 * open in a new tab. A full document in the email (its own html, head and body tags) is merged into this one by the
 * browser's parser, styles and body attributes included. AS_SENT_STYLE comes first, under everything the email sets.
 */
export interface AuthCheck {
  method: 'SPF' | 'DKIM' | 'DMARC';
  /** As the mail server wrote it: pass, fail, softfail, neutral, none, temperror, permerror, policy. */
  result: string;
  /** What it was checked for: the envelope sender (SPF), the signing domain (DKIM), the From domain (DMARC). */
  about: string | null;
}
export interface AuthResults {
  /** The authserv-id of the mail server that checked it. */
  checkedBy: string;
  checks: AuthCheck[];
}

/** A raw message's header fields, each unfolded onto one line (RFC 5322 section 2.2.3), in order. */
function headerFields(source: Buffer): string[] {
  const text = source.toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  return (end === -1 ? text : text.slice(0, end)).split(/\r?\n(?![ \t])/).map(f => f.replace(/\r?\n(?=[ \t])/g, ''));
}

/**
 * The SPF, DKIM and DMARC results of the topmost Authentication-Results header (RFC 8601): the one added last, by the
 * mail server that delivered the email to this mailbox. null when there is none, as on mail you sent.
 */
export function authResults(source: Buffer): AuthResults | null {
  const field = headerFields(source).find(f => /^authentication-results\s*:/i.test(f));
  if (field === undefined) return null;
  const parsed = parseAuthHeader(field).parsed;
  if (typeof parsed.value !== 'string') throw new Error(`Authentication-Results without an authserv-id: ${field}`);
  type Res = { value: string; [ptype: string]: unknown };
  const prop = (r: Res, ptype: string, property: string): string | null => {
    const props = r[ptype] as Record<string, string> | undefined;
    return props?.[property] ?? null;
  };
  const listed = (v: unknown): Res[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]) as Res[];
  return {
    checkedBy: parsed.value,
    checks: [
      ...listed(parsed.spf).map(r => ({ method: 'SPF' as const, result: r.value, about: prop(r, 'smtp', 'mailfrom') ?? prop(r, 'smtp', 'helo') })),
      ...listed(parsed.dkim).map(r => ({ method: 'DKIM' as const, result: r.value, about: prop(r, 'header', 'd') ?? prop(r, 'header', 'i') })),
      ...listed(parsed.dmarc).map(r => ({ method: 'DMARC' as const, result: r.value, about: prop(r, 'header', 'from') })),
    ],
  };
}

const ORIGINAL_STYLE = 'body{margin:0;padding:16px 20px;background:#fff;color:#222;font:13px/1.45 Menlo,Consolas,"Courier New",monospace}' +
  'table{border-collapse:collapse;margin:0 0 16px}th,td{text-align:left;padding:2px 16px 2px 0;vertical-align:baseline}' +
  'th{font-weight:400;color:#666}p{margin:0 0 16px;color:#666}' +
  'pre{margin:0;padding-top:16px;border-top:1px solid #ccc;white-space:pre-wrap;overflow-wrap:anywhere}';

/** The email's source as a page: the mail server's SPF, DKIM and DMARC results first, then every byte of it, headers and all. */
export function originalPage(source: Buffer): string {
  const auth = authResults(source);
  const summary = auth === null
    ? '<p>Its mail server recorded no SPF, DKIM or DMARC results for this email.</p>'
    : '<table>' + auth.checks.map(c => `<tr><th>${c.method}</th><td><b>${esc(c.result.toUpperCase())}</b>${c.about === null ? '' : ` ${esc(c.about)}`}</td></tr>`).join('') +
      `<tr><th>checked by</th><td>${esc(auth.checkedBy)}</td></tr></table>`;
  return `<!doctype html>\n<html><head><meta charset="utf-8"><style>${ORIGINAL_STYLE}</style></head><body>\n${summary}<pre>${esc(source.toString('utf8'))}</pre>\n</body></html>\n`;
}

export function asSentPage(html: string, attachments: FullAttachment[]): string {
  const parts = new Map(attachments.flatMap(a => (a.contentId === null ? [] : [[a.contentId.toLowerCase(), a] as const])));
  const inlined = html.replace(/cid:([^"'\s)>]+)/gi, (whole, ref: string) => {
    const part = parts.get(cidKey(ref));
    return part === undefined ? whole : `data:${part.contentType};base64,${part.content.toString('base64')}`;
  });
  return `<!doctype html>\n<html><head><meta charset="utf-8"><base target="_blank"><style>${AS_SENT_STYLE}</style></head><body>\n${inlined}\n</body></html>\n`;
}

/** A cid: url names a Content-ID URL-encoded (RFC 2392); one with a malformed escape is taken as written. */
function cidKey(ref: string): string {
  try {
    return decodeURIComponent(ref).toLowerCase();
  } catch (err) {
    if (err instanceof URIError) return ref.toLowerCase();
    throw err;
  }
}

/** Content-Disposition with the file name: a plain ASCII one for old browsers, and the exact one per RFC 5987. */
export function disposition(kind: 'inline' | 'attachment', filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const exact = encodeURIComponent(filename).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${exact}`;
}
