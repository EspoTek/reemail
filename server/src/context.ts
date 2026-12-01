// Everything a request handler or MCP tool needs, built once at boot (or by a test).
import type { Config } from './config.ts';
import type { DB } from './db.ts';
import type { MailEngine } from './types.ts';
import type { Hub } from './events.ts';
import type { DiscoverDeps } from './setup/discover.ts';

export interface Paths {
  /** The Ink web app, served at /. */
  webDir: string;
  /** Holds import-mailspring.mjs, served at /tools/import-mailspring.mjs. */
  toolsDir: string;
}

export interface Ctx {
  db: DB;
  config: Config;
  engine: MailEngine;
  hub: Hub;
  discover: DiscoverDeps;
  paths: Paths;
  /** The server's version, from server/package.json. */
  version: string;
}
