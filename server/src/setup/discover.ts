// Suggest IMAP and SMTP settings for an address, the way Thunderbird does:
//   1. the domain's own autoconfig file   https://autoconfig.<domain>/mail/config-v1.1.xml
//   2. Thunderbird's ISPDB                https://autoconfig.thunderbird.net/v1.1/<domain>
//   3. the ISPDB entry for the domain of the first MX host (for domains hosted by Google, Microsoft, Fastmail...)
// The first source that answers with both an IMAP and an SMTP server (TLS or STARTTLS) wins.
import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../context.ts';
import { HttpError } from '../http/errors.ts';
import { DiscoverQuery, DiscoveredSchema, ErrorSchema, jsonSchema } from '../api/schemas.ts';

const TIMEOUT_MS = 8_000;

export interface MxRecord { exchange: string; priority: number }

export interface DiscoverDeps {
  fetch: typeof fetch;
  resolveMx: (domain: string) => Promise<MxRecord[]>;
}

export interface DiscoveredServer { host: string; port: number; tls: 'tls' | 'starttls'; username: string }

export interface Discovered {
  source: 'autoconfig' | 'ispdb' | 'ispdb-mx';
  url: string;
  imap: DiscoveredServer;
  smtp: DiscoveredServer;
}

function tag(block: string, name: string): string | undefined {
  const m = new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`, 'i').exec(block);
  return m?.[1];
}

function fill(value: string, email: string): string {
  const [local, domain] = email.split('@') as [string, string];
  return value.replace(/%EMAILADDRESS%/g, email).replace(/%EMAILLOCALPART%/g, local).replace(/%EMAILDOMAIN%/g, domain);
}

/** The first server of this kind that uses TLS or STARTTLS. Plain-text servers are not offered. */
function server(xml: string, element: 'incomingServer' | 'outgoingServer', type: 'imap' | 'smtp', email: string): DiscoveredServer | undefined {
  const blocks = xml.matchAll(new RegExp(`<${element}\\s+type="${type}"\\s*>([\\s\\S]*?)</${element}>`, 'gi'));
  for (const [, block] of blocks) {
    const host = tag(block!, 'hostname');
    const port = Number(tag(block!, 'port'));
    const socket = tag(block!, 'socketType')?.toUpperCase();
    const username = tag(block!, 'username');
    const tls = socket === 'SSL' ? 'tls' : socket === 'STARTTLS' ? 'starttls' : undefined;
    if (host === undefined || !Number.isInteger(port) || tls === undefined || username === undefined) continue;
    return { host: fill(host, email), port, tls, username: fill(username, email) };
  }
  return undefined;
}

/** Parse a Thunderbird autoconfig document. Undefined when it lacks a usable IMAP or SMTP server. */
export function parseAutoconfig(xml: string, email: string): { imap: DiscoveredServer; smtp: DiscoveredServer } | undefined {
  const imap = server(xml, 'incomingServer', 'imap', email);
  const smtp = server(xml, 'outgoingServer', 'smtp', email);
  return imap === undefined || smtp === undefined ? undefined : { imap, smtp };
}

/** "aspmx.l.google.com" -> "google.com"; "mx1.example.com.au" -> "example.com.au". */
export function baseDomain(host: string): string {
  const labels = host.replace(/\.$/, '').toLowerCase().split('.');
  const secondLevel = new Set(['com', 'net', 'org', 'co', 'gov', 'edu', 'ac', 'id', 'asn', 'or', 'ne']);
  const keep = labels.length >= 3 && labels.at(-1)!.length === 2 && secondLevel.has(labels.at(-2)!) ? 3 : 2;
  return labels.slice(-keep).join('.');
}

/** One source. A network failure, a timeout or a non-200 answer means "not here": the next source is tried. */
async function tryUrl(deps: DiscoverDeps, url: string, email: string): Promise<{ imap: DiscoveredServer; smtp: DiscoveredServer } | undefined> {
  let response: Response;
  try {
    response = await deps.fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'follow' });
  } catch (err) {
    // fetch reports network and DNS failures as TypeError, and the timeout as a TimeoutError.
    if (err instanceof TypeError || (err instanceof Error && err.name === 'TimeoutError')) return undefined;
    throw err;
  }
  if (!response.ok) return undefined;
  return parseAutoconfig(await response.text(), email);
}

async function firstMxDomain(deps: DiscoverDeps, domain: string): Promise<string | undefined> {
  let records: MxRecord[];
  try {
    records = await deps.resolveMx(domain);
  } catch (err) {
    // No MX records, no such domain, or the lookup failed: this source has nothing to offer.
    if (err instanceof Error && typeof (err as NodeJS.ErrnoException).code === 'string') return undefined;
    throw err;
  }
  const first = [...records].sort((a, b) => a.priority - b.priority)[0];
  return first === undefined ? undefined : baseDomain(first.exchange);
}

export async function discover(deps: DiscoverDeps, rawEmail: string): Promise<Discovered> {
  const email = rawEmail.trim();
  const domain = email.split('@')[1]!.toLowerCase();
  const sources: [Discovered['source'], () => Promise<string | undefined>][] = [
    ['autoconfig', async () => `https://autoconfig.${domain}/mail/config-v1.1.xml?emailaddress=${encodeURIComponent(email)}`],
    ['ispdb', async () => `https://autoconfig.thunderbird.net/v1.1/${domain}`],
    ['ispdb-mx', async () => {
      const mxDomain = await firstMxDomain(deps, domain);
      return mxDomain === undefined || mxDomain === domain ? undefined : `https://autoconfig.thunderbird.net/v1.1/${mxDomain}`;
    }],
  ];
  for (const [source, urlOf] of sources) {
    const url = await urlOf();
    if (url === undefined) continue;
    const found = await tryUrl(deps, url, email);
    if (found !== undefined) return { source, url, ...found };
  }
  throw new HttpError(404, `No settings were found for ${domain}; ask the user for their provider's IMAP and SMTP settings (host, port, TLS or STARTTLS, username).`);
}

export function discoverRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.get('/api/setup/discover', {
    config: { auth: 'setup' },
    schema: {
      tags: ['setup'],
      summary: 'Suggest IMAP and SMTP settings for an email address',
      description: 'Looks the address up in the domain\'s autoconfig file, Thunderbird\'s ISPDB, and the ISPDB entry for its mail host, in that order, and returns the first match. Show the result to the user, ask for the password, then test it with POST /api/accounts/test. A 404 means nothing was found: ask the user for their provider\'s settings. Some providers need an app password instead of the normal one (Gmail, iCloud, Outlook with two-factor sign-in).',
      querystring: jsonSchema(DiscoverQuery),
      response: { 200: jsonSchema(DiscoveredSchema, 'output'), '4xx': jsonSchema(ErrorSchema, 'output') },
    },
  }, async (request) => discover(ctx.discover, (request.query as { email: string }).email));
}
