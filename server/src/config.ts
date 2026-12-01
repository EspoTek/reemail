// Server configuration. Every key is required: a server that is not fully configured must not start.
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

export interface Config {
  /** Directory for the SQLite database. */
  dataDir: string;
  /** 32 random bytes (base64). Encrypts mail account passwords at rest. Losing it means re-entering every password. */
  secretKey: Buffer;
  /** Address to bind, e.g. 127.0.0.1 behind a reverse proxy or `tailscale serve`. */
  host: string;
  port: number;
  /** The URL people and agents use to reach this server, e.g. https://mail.example.ts.net. No trailing slash. */
  publicUrl: string;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') throw new Error(`reemail: environment variable ${name} is required`);
  return value.trim();
}

export function loadConfig(): Config {
  const secretKey = Buffer.from(required('REEMAIL_SECRET_KEY'), 'base64');
  if (secretKey.length !== 32) throw new Error('reemail: REEMAIL_SECRET_KEY must be 32 bytes, base64 encoded (openssl rand -base64 32)');
  const port = Number(required('REEMAIL_PORT'));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('reemail: REEMAIL_PORT must be a port number');
  const publicUrl = required('REEMAIL_PUBLIC_URL');
  if (!/^https?:\/\/[^/]+$/.test(publicUrl)) throw new Error('reemail: REEMAIL_PUBLIC_URL must be like https://host (no path, no trailing slash)');
  const dataDir = resolve(required('REEMAIL_DATA_DIR'));
  mkdirSync(dataDir, { recursive: true });
  return { dataDir, secretKey, host: required('REEMAIL_HOST'), port, publicUrl };
}
