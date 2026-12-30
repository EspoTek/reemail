// Sending: who a reply goes to, replies, forwards, new email, and the attachments uploaded for them. Everything
// here sends for real over SMTP from the user's own accounts. All need scope 'full'.
import type { FastifyError, FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../context.ts';
import type { Draft, Person, QuotingDraft } from '../types.ts';
import { authOf } from '../auth/guard.ts';
import { newId } from '../crypto.ts';
import { HttpError } from '../http/errors.ts';
import { ATTACHMENTS_MAX_BYTES, INLINE_IMAGE_TYPES, recipients } from '../mail/send.ts';
import { disposition } from './messages.ts';
import { DraftFields, ErrorSchema, IdParam, QuotingDraftFields, jsonSchema } from './schemas.ts';

const ReplyBody = z.strictObject(QuotingDraftFields);
const ComposeBody = z.strictObject({
  accountId: z.string().min(1).max(128).describe('The mail account to send from.'),
  subject: z.string().max(998),
  ...DraftFields,
});
const UploadQuery = z.strictObject({ name: z.string().min(1).max(255).describe('The file name.') });

const DAY = 24 * 60 * 60 * 1000;
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(\s*;.*)?$/i;

/** A file name as an attachment carries it: the last part of any path, without control characters. */
function fileName(raw: string): string {
  const name = raw.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (name === '') throw new HttpError(400, 'The file needs a name.');
  return name;
}

function draftOf(body: { html: string; to: Person[]; cc: Person[]; attachments: string[] }): Draft {
  return { html: body.html, to: body.to, cc: body.cc, attachments: body.attachments };
}

function quotingDraftOf(body: z.infer<typeof ReplyBody>): QuotingDraft {
  return { ...draftOf(body), timeZone: body.timeZone };
}

export function sendRoutes(app: FastifyInstance, ctx: Ctx): void {
  const error = jsonSchema(ErrorSchema, 'output');
  const params = jsonSchema(IdParam);
  const sends = 'Sends for real over SMTP from the account and files a copy in its Sent folder. It cannot be undone. 502 with the mail server\'s reason when it refuses; 413 when the attachments come to more than 18 MB.';

  app.get('/api/threads/:id/recipients', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'Who a reply goes to',
      description: '`reply`: the latest email from someone else\'s Reply-To, else its sender. `all`: everyone else on that email as Cc too, without your own addresses. In a thread holding only your own mail, the people your latest email went to.',
      params,
      response: { '4xx': error },
    },
  }, async (request) => recipients(ctx.db, authOf(request).userId, (request.params as { id: string }).id));

  app.post('/api/threads/:id/reply', {
    config: { auth: 'full' },
    schema: { tags: ['mail'], summary: 'Reply in a thread', description: `Answers the thread's latest email from someone else (or your own, when there is none), quoting it below the text as Gmail does. ${sends} 503 when the account is not connected (the quoted email is fetched from the mail server). Returns the sent message.`, params, body: jsonSchema(ReplyBody), response: { '4xx': error, '5xx': error } },
  }, async (request) => ctx.engine.sendReply(authOf(request).userId, (request.params as { id: string }).id, quotingDraftOf(request.body as z.infer<typeof ReplyBody>)));

  app.post('/api/threads/:id/forward', {
    config: { auth: 'full' },
    schema: { tags: ['mail'], summary: 'Forward a thread\'s latest email', description: `The text, then the thread's latest email from someone else (or your own, when there is none) as it was written, with its attachments. ${sends} 503 when the account is not connected (the original is fetched from the mail server). Returns the sent message.`, params, body: jsonSchema(ReplyBody), response: { '4xx': error, '5xx': error } },
  }, async (request) => ctx.engine.forward(authOf(request).userId, (request.params as { id: string }).id, quotingDraftOf(request.body as z.infer<typeof ReplyBody>)));

  app.post('/api/compose', {
    config: { auth: 'full' },
    schema: { tags: ['mail'], summary: 'Send a new email', description: `${sends} The new conversation is a thread of its own. Returns { threadId, message }.`, body: jsonSchema(ComposeBody), response: { '4xx': error, '5xx': error } },
  }, async (request) => {
    const body = request.body as z.infer<typeof ComposeBody>;
    return ctx.engine.compose(authOf(request).userId, body.accountId, body.subject, draftOf(body));
  });

  app.get('/api/uploads/:id', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'Read an uploaded file before sending',
      description: 'Shows an uploaded image inline (PNG, JPEG, GIF, WebP) while editing a draft; any other file downloads.',
      params,
      response: { '4xx': error },
    },
  }, async (request, reply) => {
    const { userId } = authOf(request);
    const { id } = request.params as { id: string };
    const row = ctx.db.prepare('SELECT name, content_type, data FROM uploads WHERE id = ? AND user_id = ?').get(id, userId) as
      { name: string; content_type: string; data: Uint8Array } | undefined;
    if (row === undefined) throw new HttpError(404, 'That upload is not here.');
    const baseType = row.content_type.split(';')[0]!.trim().toLowerCase();
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'private, max-age=3600');
    if (INLINE_IMAGE_TYPES.has(baseType)) {
      reply.header('content-type', baseType);
      reply.header('content-disposition', disposition('inline', row.name));
      reply.header('content-security-policy', 'sandbox');
    } else {
      reply.header('content-type', 'application/octet-stream');
      reply.header('content-disposition', disposition('attachment', row.name));
    }
    return reply.send(Buffer.from(row.data));
  });

  app.delete('/api/uploads/:id', {
    config: { auth: 'full' },
    schema: { tags: ['mail'], summary: 'Take an attachment off before sending', params, response: { '4xx': error } },
  }, async (request) => {
    const { userId } = authOf(request);
    const { id } = request.params as { id: string };
    const gone = ctx.db.prepare('DELETE FROM uploads WHERE id = ? AND user_id = ?').run(id, userId);
    if (gone.changes === 0) throw new HttpError(404, 'That attachment is not here.');
    return {};
  });

  // Uploads take the file's own bytes as the body, whatever its type, so this scope parses every body as raw bytes.
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: ATTACHMENTS_MAX_BYTES }, (_request, body, done) => done(null, body));
    scope.setErrorHandler((err: FastifyError) => {
      if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        throw new HttpError(413, `That file is bigger than the ${ATTACHMENTS_MAX_BYTES / 1024 / 1024} MB one email can carry.`);
      }
      if (err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') throw new HttpError(415, 'Send the file\'s type as Content-Type.');
      throw err;
    });
    scope.post('/api/uploads', {
      config: { auth: 'full' },
      schema: {
        tags: ['mail'],
        summary: 'Upload a file to attach',
        description: 'The body is the file itself, with Content-Type set to its type. Returns { id, name, size, contentType }; send the id in `attachments`. Uploads not sent within a day are deleted.',
        querystring: jsonSchema(UploadQuery),
        response: { '4xx': error },
      },
    }, async (request) => {
      const { userId } = authOf(request);
      const body = request.body;
      if (!Buffer.isBuffer(body)) throw new HttpError(400, 'Send the file itself as the request body.');
      const contentType = request.headers['content-type'];
      if (contentType === undefined || !MIME_TYPE.test(contentType)) throw new HttpError(400, 'Send the file\'s type as Content-Type.');
      const name = fileName((request.query as { name: string }).name);
      const id = newId();
      const now = Date.now();
      ctx.db.prepare('DELETE FROM uploads WHERE user_id = ? AND created_at < ?').run(userId, now - DAY);
      ctx.db.prepare('INSERT INTO uploads (id, user_id, name, content_type, size, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, userId, name, contentType, body.length, body, now);
      return { id, name, size: body.length, contentType };
    });
  });
}
