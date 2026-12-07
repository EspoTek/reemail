// A demo reemail with invented mail, for trying the web app without touching anyone's real mail.
//
//   cd server
//   REEMAIL_DEMO_PASSWORD=<a password you choose> node --experimental-strip-types scripts/seed-demo.ts seed
//       Makes ../.dev/demo-data/ from scratch: an env file (its own secret key, port 8788), an owner
//       (sam@rivera.example, with that password), three invented accounts, each with the buckets its mail is filed in, and the invented
//       mail of mockups/shared/seed.sample.js, written straight into SQLite through the server's own ingest.
//   node --experimental-strip-types scripts/seed-demo.ts empty
//       Makes ../.dev/demo-empty/: an env file (port 8790) and no data, for the first-run owner setup.
//   node --env-file=../.dev/demo-data/env --experimental-strip-types scripts/seed-demo.ts serve
//       Runs the server on that data (as src/index.ts does) with two additions for testing:
//         - a local SMTP server (127.0.0.1:2525 for demo-data) that the Personal account sends through. It keeps what it
//           receives in memory and never passes anything on, so a reply from that account "sends" and goes nowhere.
//           The other accounts use smtp.invalid, which cannot be reached, so sending from them fails.
//         - a control port (127.0.0.1:8789 for demo-data): POST /deliver with JSON { account, fromName, fromEmail, subject, body }
//           delivers a new message to that account as if it had just arrived over IMAP (the server's own ingest,
//           so a waited-on sender sets off the arrival, live, on every open client).
//
// Every account's IMAP host is imap.invalid, which never resolves, so each shows a sync error. That is expected.
// Nothing here talks to a real mail server or a real address. .dev/ is gitignored.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { Resolver } from 'node:dns/promises';
import { SMTPServer } from 'smtp-server';
import { openDb, tx } from '../src/db.ts';
import { encryptSecret, hashPassword, newId } from '../src/crypto.ts';
import { loadConfig } from '../src/config.ts';
import { createHub, engineEvents } from '../src/events.ts';
import { createMailEngineWith } from '../src/mail/index.ts';
import { ingestMessages, type FetchedMessage } from '../src/mail/ingest.ts';
import { parseMessage } from '../src/mail/parse.ts';
import { loadAccount } from '../src/mail/connect.ts';
import { buildApp } from '../src/http/app.ts';
import { createClaimToken } from '../src/auth/tokens.ts';
import { huesInUse, pickHue } from '../src/state/hues.ts';
import type { Ctx } from '../src/context.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
// Each demo's own ports for the test SMTP server and the control port, so two demos can run side by side.
const DEMO_PORTS = { data: { http: 8788, smtp: 2525, control: 8789 }, empty: { http: 8790, smtp: 2526, control: 8798 } };
const DEMO_SMTP_USER = 'demo';
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

interface SeedPerson { name: string; email: string }
interface SeedMessage { id: string; from: SeedPerson; to: SeedPerson[]; ago: number; mine: boolean; body: string }
interface SeedThread {
  id: string; accountId: string; subject: string; from: SeedPerson; unread: boolean;
  attachments: string[]; messages: SeedMessage[]; bucketId: string | null; dueIn: number | null;
}
interface Seed {
  accounts: { id: string; email: string; name: string; label: string }[];
  buckets: { id: string; name: string }[];
  threads: SeedThread[];
  waiting: { accountId: string; who: string; email: string | null; note: string; arrivedThreadId: string | null }[];
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`seed-demo: set ${name}`);
  return value;
}

/** The invented mail the mockups use, read from mockups/shared/seed.sample.js. */
function sampleSeed(): Seed {
  const window: { REEMAIL_SEED_SAMPLE?: Seed } = {};
  runInNewContext(readFileSync(join(repo, 'mockups/shared/seed.sample.js'), 'utf8'), { window });
  if (window.REEMAIL_SEED_SAMPLE === undefined) throw new Error('seed-demo: seed.sample.js did not set REEMAIL_SEED_SAMPLE');
  return window.REEMAIL_SEED_SAMPLE;
}

function writeEnv(dir: string, ports: { http: number; smtp: number; control: number }): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'env'), [
    `REEMAIL_DATA_DIR=${dir}`,
    `REEMAIL_SECRET_KEY=${randomBytes(32).toString('base64')}`,
    'REEMAIL_HOST=127.0.0.1',
    `REEMAIL_PORT=${ports.http}`,
    `REEMAIL_PUBLIC_URL=http://127.0.0.1:${ports.http}`,
    `DEMO_SMTP_PORT=${ports.smtp}`,
    `DEMO_CONTROL_PORT=${ports.control}`,
    '',
  ].join('\n'), { mode: 0o600 });
}

function freshDir(dir: string): void {
  if (!dir.startsWith(join(repo, '.dev') + '/')) throw new Error(`seed-demo: refusing to clear ${dir}, which is not under .dev/`);
  if (existsSync(dir)) rmSync(dir, { recursive: true });
}

/** "Sam Rivera <sam@rivera.example>", quoted when the name needs it. */
function addr(p: SeedPerson): string {
  return /^[\p{L}\p{N} .'-]*$/u.test(p.name) ? `${p.name} <${p.email}>` : `"${p.name.replace(/"/g, '')}" <${p.email}>`;
}

/** One RFC 5322 message: plain text, with tiny attachments when the sample names some. */
function rawMessage(o: { from: SeedPerson; to: SeedPerson[]; subject: string; date: number; messageId: string; inReplyTo: string | null; references: string[]; body: string; attachments: string[] }): Buffer {
  const head = [
    `From: ${addr(o.from)}`,
    `To: ${o.to.map(addr).join(', ')}`,
    `Subject: ${o.subject}`,
    `Date: ${new Date(o.date).toUTCString()}`,
    `Message-ID: <${o.messageId}>`,
    ...(o.inReplyTo ? [`In-Reply-To: <${o.inReplyTo}>`, `References: ${o.references.map((r) => `<${r}>`).join(' ')}`] : []),
    'MIME-Version: 1.0',
  ];
  const text = ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', Buffer.from(o.body, 'utf8').toString('base64')];
  if (o.attachments.length === 0) return Buffer.from([...head, ...text].join('\r\n'), 'utf8');
  const boundary = `demo-${randomBytes(6).toString('hex')}`;
  const parts = [`--${boundary}`, ...text];
  for (const name of o.attachments) {
    parts.push(`--${boundary}`, `Content-Type: application/octet-stream; name="${name}"`, `Content-Disposition: attachment; filename="${name}"`,
      'Content-Transfer-Encoding: base64', '', Buffer.from(`An invented attachment called ${name}.`).toString('base64'));
  }
  parts.push(`--${boundary}--`, '');
  return Buffer.from([...head, `Content-Type: multipart/mixed; boundary="${boundary}"`, '', ...parts].join('\r\n'), 'utf8');
}

function ymdIn(days: number): string {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function seed(): Promise<void> {
  const password = required('REEMAIL_DEMO_PASSWORD');
  const dir = join(repo, '.dev/demo-data');
  freshDir(dir);
  writeEnv(dir, DEMO_PORTS.data);
  const key = Buffer.from(/REEMAIL_SECRET_KEY=(.*)/.exec(readFileSync(join(dir, 'env'), 'utf8'))![1]!, 'base64');
  const db = openDb(dir);
  const s = sampleSeed();
  const now = Date.now();
  const userId = newId();
  console.log(`seed-demo: owner, buckets and ${s.accounts.length} accounts`);
  db.prepare('INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(userId, s.accounts[0]!.email, s.accounts[0]!.name, hashPassword(password), now);
  const accountIds = new Map<string, string>();
  s.accounts.forEach((a, position) => {
    const id = newId();
    accountIds.set(a.id, id);
    // Personal sends through the local test SMTP server; the others through a host that does not exist.
    const local = a.id === 'home';
    db.prepare(`INSERT INTO mail_accounts (id, user_id, email, name, position, imap_host, imap_port, imap_tls, imap_username, imap_password_enc,
        smtp_host, smtp_port, smtp_tls, smtp_username, smtp_password_enc, created_at, sync_state, sync_error, last_sync_at, sent_path)
      VALUES (?, ?, ?, ?, ?, 'imap.invalid', 993, 'tls', ?, ?, ?, ?, ?, ?, ?, ?, 'new', NULL, NULL, 'Sent')`).run(
      id, userId, a.email, a.name, position, a.email, encryptSecret(key, 'invented'),
      local ? '127.0.0.1' : 'smtp.invalid', local ? DEMO_PORTS.data.smtp : 465, local ? 'starttls' : 'tls', DEMO_SMTP_USER,
      encryptSecret(key, local ? demoSmtpPassword(key) : 'invented'), now);
  });

  // Buckets belong to one mail account: each account gets the sample buckets its sample mail is filed in, in the
  // sample's order. An account with no mail in a bucket starts with none, as a real one does.
  const bucketIds = new Map<string, string>();   // "<sample account id> <sample bucket id>" -> bucket id
  for (const a of s.accounts) {
    const used = s.buckets.filter(b => s.threads.some(t => t.accountId === a.id && t.bucketId === b.id));
    used.forEach((b, position) => {
      const id = newId();
      bucketIds.set(`${a.id} ${b.id}`, id);
      db.prepare('INSERT INTO buckets (id, user_id, account_id, name, position, created_at, hue) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, userId, accountIds.get(a.id)!, b.name, position, now, pickHue(huesInUse(db, userId)));
    });
  }

  console.log(`seed-demo: ${s.threads.length} threads`);
  const threadIds = new Map<string, string>();
  let uid = 0;
  for (const t of s.threads) {
    const account = loadAccount(db, accountIds.get(t.accountId)!);
    const fetched: FetchedMessage[] = [];
    let prev: string | null = null;
    const refs: string[] = [];
    for (const [i, m] of t.messages.entries()) {
      const messageId = `${t.id}-${i}@demo.example`;
      const date = now - m.ago * MIN;
      const last = i === t.messages.length - 1;
      const subject = i === 0 ? t.subject : (/^re:/i.test(t.subject) ? t.subject : `Re: ${t.subject}`);
      const raw = rawMessage({ from: m.from, to: m.to, subject, date, messageId, inReplyTo: prev, references: [...refs], body: m.body,
        attachments: last && !m.mine ? t.attachments : [] });
      fetched.push({ parsed: await parseMessage(raw), folderPath: m.mine ? 'Sent' : 'INBOX', inSent: m.mine, uidvalidity: 1, uid: ++uid, seen: !t.unread || m.mine, receivedAt: date });
      if (prev) refs.push(prev);
      prev = messageId;
    }
    const result = tx(db, () => ingestMessages(db, account, fetched, 'initial', now));
    const threadId = result.threadIds[0];
    if (threadId === undefined || result.threadIds.length !== 1) throw new Error(`seed-demo: ${t.id} did not become one thread`);
    threadIds.set(t.id, threadId);
    if (t.bucketId !== null) {
      db.prepare("UPDATE threads SET status = 'bucket', bucket_id = ?, due = ? WHERE id = ?")
        .run(bucketIds.get(`${t.accountId} ${t.bucketId}`)!, t.dueIn === null ? null : ymdIn(t.dueIn), threadId);
    }
  }

  console.log(`seed-demo: ${s.waiting.length} waits`);
  s.waiting.forEach((w, i) => {
    const arrived = w.arrivedThreadId === null ? null : threadIds.get(w.arrivedThreadId)!;
    db.prepare(`INSERT INTO waits (id, user_id, account_id, who, email, note, created_at, thread_id, arrived_at, acked)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(newId(), userId, accountIds.get(w.accountId)!, w.who, w.email, w.note,
      now - (i + 2) * DAY, arrived, arrived === null ? null : now - 5 * MIN);
  });
  db.close();
  console.log(`seed-demo: done. Sign in at http://127.0.0.1:8788 as ${s.accounts[0]!.email} with REEMAIL_DEMO_PASSWORD, after:`);
  console.log('  node --env-file=../.dev/demo-data/env --experimental-strip-types scripts/seed-demo.ts serve');
}

function empty(): void {
  const dir = join(repo, '.dev/demo-empty');
  freshDir(dir);
  writeEnv(dir, DEMO_PORTS.empty);
  console.log('seed-demo: made .dev/demo-empty (no owner yet). Run:');
  console.log('  node --env-file=../.dev/demo-empty/env --experimental-strip-types scripts/seed-demo.ts serve');
}

/** The local test SMTP server's password, derived from the demo's own secret key so it is never written down. */
function demoSmtpPassword(key: Buffer): string {
  return `demo-${key.subarray(0, 9).toString('hex')}`;
}

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function serve(): Promise<void> {
  const config = loadConfig();
  const db = openDb(config.dataDir);
  const hub = createHub();
  const events = engineEvents(db, hub);
  const smtpPort = Number(required('DEMO_SMTP_PORT'));
  const controlPort = Number(required('DEMO_CONTROL_PORT'));

  // The local SMTP server: takes what the Personal account sends, keeps a count, passes nothing on.
  let received = 0;
  const smtp = new SMTPServer({
    logger: false,
    authMethods: ['PLAIN', 'LOGIN'],
    onAuth(auth, _session, cb) {
      if (auth.username === DEMO_SMTP_USER && auth.password === demoSmtpPassword(config.secretKey)) cb(null, { user: DEMO_SMTP_USER });
      else cb(Object.assign(new Error('535 5.7.8 Authentication credentials invalid'), { responseCode: 535 }));
    },
    onData(stream, session, cb) {
      stream.on('data', () => {});
      stream.on('end', () => {
        received++;
        console.log(`[demo smtp] kept reply ${received} (to ${session.envelope.rcptTo.length} recipient(s)); nothing was passed on`);
        cb();
      });
    },
  });
  await new Promise<void>((ok) => smtp.listen(smtpPort, '127.0.0.1', () => ok()));

  const engine = createMailEngineWith({ db, config, events }, {
    tls: { rejectUnauthorized: false },   // the local test SMTP server's own certificate
    sentCopyDelayMs: 10_000,
    imapSilenceMs: 60_000,
    log: (line) => console.log(`[mail] ${line}`),
  });
  const resolver = new Resolver({ timeout: 8_000, tries: 1 });
  const ctx: Ctx = {
    db, config, engine, hub,
    discover: { fetch, resolveMx: (domain) => resolver.resolveMx(domain) },
    paths: { webDir: join(repo, 'web'), toolsDir: join(repo, 'tools') },
    version: 'demo',
  };
  const app = await buildApp(ctx, { level: 'warn' });
  if ((db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n === 0) {
    const { token } = createClaimToken(db);
    console.log(`Open ${config.publicUrl}/?claim=${token} to create the owner account.`);
  }
  await app.listen({ host: config.host, port: config.port });
  await engine.start();

  // The control port: deliver an invented message to an account, as if it had arrived just now.
  let seq = 0;
  createServer((req, res) => {
    void (async () => {
      if (req.method !== 'POST' || req.url !== '/deliver') { res.writeHead(404).end('POST /deliver\n'); return; }
      const m = JSON.parse(await body(req)) as { account: string; fromName: string; fromEmail: string; subject: string; body: string };
      for (const k of ['account', 'fromName', 'fromEmail', 'subject', 'body'] as const) {
        if (typeof m[k] !== 'string' || m[k] === '') { res.writeHead(400).end(`${k} is required\n`); return; }
      }
      const row = db.prepare('SELECT id, user_id FROM mail_accounts WHERE email = ?').get(m.account) as { id: string; user_id: string } | undefined;
      if (row === undefined) { res.writeHead(404).end(`no account ${m.account}\n`); return; }
      const account = loadAccount(db, row.id);
      const date = Date.now();
      const raw = rawMessage({ from: { name: m.fromName, email: m.fromEmail }, to: [{ name: account.name, email: account.email }], subject: m.subject,
        date, messageId: `delivered-${date}-${++seq}@demo.example`, inReplyTo: null, references: [], body: m.body, attachments: [] });
      const fetched: FetchedMessage = { parsed: await parseMessage(raw), folderPath: 'INBOX', inSent: false, uidvalidity: 1, uid: 1_000_000 + date % 1_000_000 + seq, seen: false, receivedAt: date };
      const result = tx(db, () => ingestMessages(db, account, [fetched], 'live', date));
      if (result.threadIds.length) events.threadsChanged(row.user_id, result.threadIds);
      for (const a of result.arrivals) events.arrival(row.user_id, a.waitId, a.threadId);
      console.log(`[demo] delivered "${m.subject}" to ${m.account}: ${result.threadIds.length} thread(s), ${result.arrivals.length} arrival(s)`);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result) + '\n');
    })().catch((err: unknown) => {
      console.error(err);
      res.writeHead(500).end(`${err instanceof Error ? err.message : String(err)}\n`);
    });
  }).listen(controlPort, '127.0.0.1');

  console.log(`seed-demo: serving ${config.dataDir} at ${config.publicUrl}; test SMTP on 127.0.0.1:${smtpPort}; POST http://127.0.0.1:${controlPort}/deliver to deliver mail`);
}

const command = process.argv[2];
if (command === 'seed') await seed();
else if (command === 'empty') empty();
else if (command === 'serve') await serve();
else throw new Error('usage: seed-demo.ts seed | empty | serve (see the top of the file)');
