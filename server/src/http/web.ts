// The web app's files, cached by browsers, the desktop apps and Cloudflare until the next deploy that changes them.
//
// The page (index.html) is sent no-cache, so every load asks again (a 304 when nothing changed). Each local script and
// stylesheet it loads, and its icon, is given a ?v= of a hash of that file's contents, and a file asked for with the
// ?v= of its contents now is sent to be kept for a year: a deploy that changes a file changes its address. Anything
// else (a file asked for without ?v=, or with an old one) is sent no-cache, which Cloudflare stretches to four hours
// for scripts and the like, so the app loads every file through index.html.
//
// The page is versioned each time it is asked for, so an edit to web/ shows on the next load without a restart.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';

const KEEP = 'public, max-age=31536000, immutable';
const ASK_AGAIN = 'no-cache';

/** The first 12 hex digits of the SHA-256 of a file's contents. */
export function fileVersion(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 12);
}

/** The local files a page loads from <script src> and <link href>, as written in it. */
const ASSET = /<(?:script|link)\b[^>]*?\b(?:src|href)="([^"]+)"/g;

/**
 * index.html with every local asset address given its version. An address that names no file in webDir is a broken
 * page, and fails here rather than being sent unversioned (and so never refreshed).
 */
export function versionedPage(webDir: string): string {
  const root = resolve(webDir);
  return readFileSync(join(root, 'index.html'), 'utf8').replace(ASSET, (tag: string, url: string) => {
    if (/^(?:[a-z]+:|\/\/)/i.test(url)) return tag;   // https:, data: and the like are not ours to version
    if (url.includes('?')) throw new Error(`reemail: index.html loads ${url}, which already has a query: leave versioning to the server`);
    const path = resolve(root, url.replace(/^\//, ''));
    if (!path.startsWith(root + sep) || !existsSync(path) || !statSync(path).isFile()) {
      throw new Error(`reemail: index.html loads ${url}, which is not a file in ${root}`);
    }
    return tag.replace(`"${url}"`, `"${url}?v=${fileVersion(path)}"`);
  });
}

export async function webRoutes(app: FastifyInstance, webDir: string): Promise<void> {
  const root = resolve(webDir);
  const page = async (request: FastifyRequest, reply: FastifyReply) => {
    const html = versionedPage(root);
    // Through Cloudflare the page comes with no ETag at all (it drops them on this zone's HTML, weak or strong; seen
    // 2026-12-03), so there a load fetches the whole page (about 70 KB gzipped) while its files come from the cache.
    const etag = `W/"${createHash('sha256').update(html).digest('hex').slice(0, 24)}"`;
    reply.header('cache-control', ASK_AGAIN).header('etag', etag);
    if (request.headers['if-none-match'] === etag) return reply.code(304).send();
    return reply.type('text/html; charset=utf-8').send(html);
  };
  // Not API routes, so not in the OpenAPI document.
  app.get('/', { schema: { hide: true } }, page);
  app.get('/index.html', { schema: { hide: true } }, page);

  await app.register(fastifyStatic, {
    root, index: false, wildcard: true, cacheControl: false,
    setHeaders: (reply, path) => {
      const v = (reply.request.query as Record<string, unknown>)['v'];
      reply.header('cache-control', typeof v === 'string' && v === fileVersion(path) ? KEEP : ASK_AGAIN);
    },
  });
}
