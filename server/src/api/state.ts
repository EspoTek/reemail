// The web app's routes: state, live events, triage, undo and opening (sending is in send.ts). All need scope 'full'.
import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../context.ts';
import type { Action, StateSnapshot } from '../types.ts';
import { authOf } from '../auth/guard.ts';
import { applyActions, openThread, redo, undo, type Place } from '../state/actions.ts';
import { accounts, activeThreads, buckets, redoLabel, thread, todos, undoLabel, waits } from '../state/views.ts';
import { ActionsBody, ErrorSchema, IdParam, jsonSchema } from './schemas.ts';

export function stateRoutes(app: FastifyInstance, ctx: Ctx): void {
  const error = jsonSchema(ErrorSchema, 'output');
  const params = jsonSchema(IdParam);
  const changes = 'Returns { events }: the same ServerEvents every client of this user receives on GET /api/events.';

  app.get('/api/state', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'Everything the app needs to start',
      description: 'The user, accounts, every account\'s buckets, open waits, open todos, the undo and redo labels, and every thread that is new or in a bucket (plus any thread an open wait points at), each with all its messages.',
    },
  }, async (request): Promise<StateSnapshot> => {
    const { userId } = authOf(request);
    const user = ctx.db.prepare('SELECT id, email, name FROM users WHERE id = ?').get(userId) as StateSnapshot['user'];
    return {
      user,
      accounts: accounts(ctx.db, userId),
      buckets: buckets(ctx.db, userId),
      threads: activeThreads(ctx.db, userId),
      waits: waits(ctx.db, userId),
      todos: todos(ctx.db, userId),
      undoLabel: undoLabel(ctx.db, userId),
      redoLabel: redoLabel(ctx.db, userId),
      serverTime: Date.now(),
    };
  });

  app.get('/api/threads/:id', {
    config: { auth: 'full' },
    schema: { tags: ['mail'], summary: 'One thread with its messages, in any status', params, response: { '4xx': error } },
  }, async (request) => thread(ctx.db, authOf(request).userId, (request.params as { id: string }).id));

  app.get('/api/events', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'Live updates (Server-Sent Events)',
      description: 'One "data:" line of JSON per ServerEvent, for every change made by any client or by incoming mail. The first event is always { type: "resync" }: fetch GET /api/state then, and again whenever another resync arrives. A comment line is sent every 25 seconds to keep the connection open.',
      produces: ['text/event-stream'],
    },
  }, async (request, reply) => {
    const { userId } = authOf(request);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(`retry: 3000\n\ndata: ${JSON.stringify({ type: 'resync' })}\n\n`);
    ctx.hub.add(userId, res);
  });

  app.post('/api/actions', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'Sort mail: apply triage actions as one undo step',
      description: `All actions run in one transaction and become one undo step labelled with "label", stored with "place". It empties the redo list. ${changes}`,
      body: jsonSchema(ActionsBody),
      response: { '4xx': error },
    },
  }, async (request) => {
    const body = request.body as { label: string; place: Place; actions: Action[] };
    return applyActions(ctx.db, ctx.hub, ctx.engine, authOf(request).userId, body.label, body.place, body.actions);
  });

  app.post('/api/undo', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'Undo the latest step',
      description: `Puts back what the latest step changed, except what has changed again since (mail that arrived since is kept), and puts the step on the redo list. Returns { undone: label, place, events } with the place the step was taken on; the events end with the new undo and redo labels. 409 when there is nothing to undo.`,
      response: { '4xx': error },
    },
  }, async (request) => undo(ctx.db, ctx.hub, ctx.engine, authOf(request).userId));

  app.post('/api/redo', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'Redo the latest undone step',
      description: `Does again what the latest undo took back, except what has changed again since, with the same mail-server changes as the first time, and puts the step back on the undo list. Returns { redone: label, place, events }; the events end with the new undo and redo labels. 409 when there is nothing to redo.`,
      response: { '4xx': error },
    },
  }, async (request) => redo(ctx.db, ctx.hub, ctx.engine, authOf(request).userId));

  app.post('/api/threads/:id/open', {
    config: { auth: 'full' },
    schema: {
      tags: ['mail'],
      summary: 'Open a thread: mark it read and lift a kick',
      description: `Not an undo step. ${changes}`,
      params,
      response: { '4xx': error },
    },
  }, async (request) => openThread(ctx.db, ctx.hub, ctx.engine, authOf(request).userId, (request.params as { id: string }).id));
}
