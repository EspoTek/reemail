import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { ServerEvent } from '../src/types.ts';
import { engineEvents } from '../src/events.ts';
import { call, makeApp, owner, seedAccount, seedThread } from './core-helpers.ts';

/** Read SSE "data:" events from a fetch response body. */
function sseReader(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return async function next(): Promise<ServerEvent> {
    for (;;) {
      const frame = buffer.indexOf('\n\n');
      if (frame >= 0) {
        const block = buffer.slice(0, frame);
        buffer = buffer.slice(frame + 2);
        const data = block.split('\n').find((l) => l.startsWith('data: '));
        if (data !== undefined) return JSON.parse(data.slice(6));
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('the event stream ended');
      buffer += decoder.decode(value, { stream: true });
    }
  };
}

test('the event stream gets changes made by another request and by the mail engine', async (tc) => {
  const t = await makeApp();
  const { cookie, userId } = await owner(t);
  const accountId = seedAccount(t, userId);
  const threadId = seedThread(t, userId, accountId);
  await t.app.listen({ host: '127.0.0.1', port: 0 });
  tc.after(() => t.app.close());
  const { port } = t.app.server.address() as AddressInfo;

  const controller = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { cookie }, signal: controller.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type')!, /text\/event-stream/);
  const next = sseReader(res.body!);
  assert.deepEqual(await next(), { type: 'resync' });

  // Another request (another client) sorts the thread.
  const sorted = await call(t, cookie, 'POST', '/api/actions', { label: 'Done', place: {}, actions: [{ type: 'done', threadId }] });
  assert.equal(sorted.statusCode, 200);
  const threads = await next();
  assert.deepEqual(threads, { type: 'threads', threads: [], removedIds: [threadId] });
  assert.deepEqual(await next(), { type: 'undo', label: 'Done', redoLabel: null });

  // The mail engine reports new mail.
  const fresh = seedThread(t, userId, accountId, 'Lunch?');
  engineEvents(t.db, t.ctx.hub).threadsChanged(userId, [fresh]);
  const arrived = await next();
  assert.equal(arrived.type, 'threads');
  assert.equal((arrived as Extract<ServerEvent, { type: 'threads' }>).threads[0]!.subject, 'Lunch?');

  controller.abort();
});
