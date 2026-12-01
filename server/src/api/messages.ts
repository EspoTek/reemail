// An email's attachments and the email as it was sent (its HTML). Both fetch the message's source from the mail server
// (read-only) and serve the sender's content with headers that keep it from running anything. Auth: scope 'full'.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../context.ts';
import { authOf } from '../auth/guard.ts';
import { HttpError } from '../http/errors.ts';
import { parseFull } from '../mail/parse.ts';
import type { FullAttachment } from '../mail/parse.ts';
import { ErrorSchema, jsonSchema } from './schemas.ts';

const MessageParam = z.strictObject({ id: z.string().min(1).max(128) });
const AttachmentParams = MessageParam.extend({ n: z.string().regex(/^\d{1,4}$/).describe('The attachment\'s index in the message\'s `attachments`.') });
const AttachmentQuery = z.strictObject({ download: z.literal('1').optional().describe('Always download, even a file the browser could show.') });

/**
 * The attachment types a browser shows by itself, served as exactly this type. Images and text are sandboxed; a PDF is
 * not, because Chrome's PDF viewer refuses a sandboxed document. Everything else downloads.
 */
const INLINE = new Map<string, { type: string; sandbox: boolean }>([
  ['application/pdf', { type: 'application/pdf', sandbox: false }],
  ['image/png', { type: 'image/png', sandbox: true }],
  ['image/jpeg', { type: 'image/jpeg', sandbox: true }],
  ['image/gif', { type: 'image/gif', sandbox: true }],
  ['image/webp', { type: 'image/webp', sandbox: true }],
  ['text/plain', { type: 'text/plain; charset=utf-8', sandbox: true }],
]);

/** The email's own HTML may show images and styles from anywhere (the owner asked for images), but never run anything. */
export const AS_SENT_CSP = "sandbox allow-popups allow-popups-to-escape-sandbox; script-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'";

export function messageRoutes(app: FastifyInstance, ctx: Ctx): void {
  const error = jsonSchema(ErrorSchema, 'output');
  const unavailable = 'Fetched from the mail server: 404 when the email is not there any more, 409 when it is not on the server yet (a reply just sent), 503 when its account is not connected right now.';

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
    const full = await parseFull(await ctx.engine.fetchSource(authOf(request).userId, id));
    // Attachment n is the nth one listed (inline images the HTML shows are not listed).
    const attachment = full.attachments.filter(a => !a.related)[Number(n)];
    if (attachment === undefined) throw new HttpError(404, `This email has no attachment number ${n}.`);
    const inline = download === undefined ? INLINE.get(attachment.contentType.toLowerCase()) : undefined;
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
    const full = await parseFull(await ctx.engine.fetchSource(authOf(request).userId, id));
    if (full.html === null) throw new HttpError(404, 'This email has no HTML version.');
    return reply
      .header('content-type', 'text/html; charset=utf-8')
      .header('content-security-policy', AS_SENT_CSP)
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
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
