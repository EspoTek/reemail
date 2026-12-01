// Boot: config, database, mail engine (its events feed the live-update hub), HTTP server, then sync.
import { readFileSync } from 'node:fs';
import { Resolver } from 'node:dns/promises';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { createMailEngine } from './mail/index.ts';
import { createHub, engineEvents } from './events.ts';
import { buildApp } from './http/app.ts';
import { createClaimToken } from './auth/tokens.ts';
import type { Ctx } from './context.ts';

// src/index.ts and the bundled dist/server.mjs both sit one level below server/, so these resolve the same from either.
const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

const { version } = JSON.parse(readFileSync(here('../package.json'), 'utf8')) as { version: unknown };
if (typeof version !== 'string') throw new Error('reemail: server/package.json has no version');

const config = loadConfig();
const db = openDb(config.dataDir);
const hub = createHub();
const engine = createMailEngine({ db, config, events: engineEvents(db, hub) });
const resolver = new Resolver({ timeout: 8_000, tries: 1 });

const ctx: Ctx = {
  db,
  config,
  engine,
  hub,
  discover: { fetch, resolveMx: (domain) => resolver.resolveMx(domain) },
  paths: { webDir: here('../../web'), toolsDir: here('../../tools') },
  version,
};

const app = await buildApp(ctx, {
  level: 'info',
  // The query string is left out of request logs: the owner's claim link carries a token there.
  serializers: { req: (req: { method: string; url: string }) => ({ method: req.method, url: req.url.split('?')[0] }) },
});

if ((db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n === 0) {
  const { token } = createClaimToken(db);
  app.log.info(`Open ${config.publicUrl}/?claim=${token} to create the owner account.`);
}

await app.listen({ host: config.host, port: config.port });
await engine.start();

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  app.log.info(`${signal}: shutting down`);
  await app.close();
  await engine.stop();
  db.close();
}
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
