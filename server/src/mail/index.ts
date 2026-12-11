// The mail engine: keeps every account in sync with its mail server (read-only), sends replies, forwards and new
// mail over SMTP and files them in Sent, and makes the changes the core queues in mail_changes (moves for Done, Bin
// and undo; \Seen). The core talks to it only through the MailEngine interface in types.ts.
import type { ConnectionOptions } from 'node:tls';
import type { AccountSettings, ConnectionTest, MailEngine, MailEngineDeps } from '../types.ts';
import { AccountRunner } from './account.ts';
import { describeError, imapClient, smtpTransport, withTimeout } from './connect.ts';
import { compose, forward, httpError, sendReply } from './send.ts';
import type { Sent, SendContext } from './send.ts';
import { fetchSource } from './source.ts';
import { keepFound, openFound, searchServer } from './found.ts';

const TEST_TIMEOUT_MS = 20_000;

/** Wiring that differs in tests; production uses `createMailEngine`. */
export interface EngineOptions {
  /** Extra TLS options for IMAP and SMTP connections. Empty in production; tests trust a local test server with it. */
  tls: ConnectionOptions;
  /** How long after sending a reply to look for it in Sent before filing a copy. */
  sentCopyDelayMs: number;
  /** How long an account's mail server may say nothing while a command waits before its connection is given up on (imapClient). */
  imapSilenceMs: number;
  log(line: string): void;
}

/**
 * A minute: a server that says nothing for that long while a command waits is gone, and a request waiting behind it
 * is still answered over a new connection well inside Cloudflare's 125 seconds.
 */
const IMAP_SILENCE_MS = 60_000;

export function createMailEngine(deps: MailEngineDeps): MailEngine {
  return createMailEngineWith(deps, { tls: {}, sentCopyDelayMs: 10_000, imapSilenceMs: IMAP_SILENCE_MS, log: line => console.log(`[mail] ${line}`) });
}

export function createMailEngineWith(deps: MailEngineDeps, options: EngineOptions): MailEngine {
  const { db, config, events } = deps;
  const runners = new Map<string, AccountRunner>();
  const runnerCtx = { db, secretKey: config.secretKey, tls: options.tls, imapSilenceMs: options.imapSilenceMs, events, log: options.log };

  function run(accountId: string): void {
    if (runners.has(accountId)) throw new Error(`reemail: account ${accountId} is already syncing`);
    const runner = new AccountRunner(runnerCtx, accountId);
    runners.set(accountId, runner);
    runner.start();
  }

  const sendCtx: SendContext = {
    db, secretKey: config.secretKey, tls: options.tls, sentCopyDelayMs: options.sentCopyDelayMs,
    fetchSource: (userId, messageId) => fetchSource({ db, runners }, userId, messageId),
  };

  const foundCtx = { db, runners, log: options.log };

  /** After sending: tell clients about the thread, and look for the copy in Sent when it is due. */
  function sent(userId: string, s: Sent): Sent {
    events.threadsChanged(userId, [s.threadId]);
    // If the account is not connected right now, its next connection files the copy.
    runners.get(s.accountId)?.scheduleCopy(s.copyDueAt);
    return s;
  }

  return {
    async start() {
      const rows = db.prepare('SELECT id FROM mail_accounts ORDER BY created_at').all() as { id: string }[];
      for (const row of rows) if (!runners.has(row.id)) run(row.id);
      options.log(`syncing ${rows.length} account${rows.length === 1 ? '' : 's'}`);
    },

    async stop() {
      const all = [...runners.values()];
      runners.clear();
      await Promise.all(all.map(r => r.stop()));
    },

    accountAdded(accountId) {
      run(accountId);
    },

    async accountRemoved(accountId) {
      const runner = runners.get(accountId);
      // An account that was never started (the engine not started, as in tests) has nothing to disconnect.
      if (!runner) return;
      runners.delete(accountId);
      await runner.stop();
    },

    async testConnection(settings: AccountSettings): Promise<ConnectionTest> {
      const [imap, smtp] = await Promise.all([testImap(settings.imap, options.tls), testSmtp(settings.smtp, options.tls)]);
      return { imap, smtp };
    },

    async sendReply(userId, threadId, draft) {
      return sent(userId, await sendReply(sendCtx, userId, threadId, draft)).view;
    },

    async forward(userId, threadId, draft) {
      return sent(userId, await forward(sendCtx, userId, threadId, draft)).view;
    },

    async compose(userId, accountId, subject, draft) {
      const s = sent(userId, await compose(sendCtx, userId, accountId, subject, draft));
      return { threadId: s.threadId, message: s.view };
    },

    fetchSource(userId, messageId) {
      return sendCtx.fetchSource(userId, messageId);
    },

    searchServer(userId, q, accountId) {
      return searchServer(foundCtx, userId, q, accountId);
    },

    openFound(userId, ref) {
      return openFound(foundCtx, userId, ref);
    },

    async keepFound(userId, ref) {
      const threadId = await keepFound(foundCtx, userId, ref, Date.now());
      events.threadsChanged(userId, [threadId]);
      return threadId;
    },

    changesQueued(accountId) {
      // An account that is not running yet works through its queue when it connects.
      runners.get(accountId)?.changesQueued();
    },

    async listFolders(accountId) {
      const runner = runners.get(accountId);
      const folders = runner === undefined ? 'offline' : await runner.listFolders();
      if (folders === 'offline') throw httpError(503, "This account isn't connected right now, so its folders can't be listed.");
      return folders;
    },

    foldersChanged(accountId) {
      // An account that is not running yet reads its folders when it connects.
      runners.get(accountId)?.foldersChanged();
    },
  };
}

async function testImap(s: AccountSettings['imap'], tls: ConnectionOptions): Promise<ConnectionTest['imap']> {
  const client = imapClient(s, tls, TEST_TIMEOUT_MS, TEST_TIMEOUT_MS);
  let late: Error | null = null;
  client.on('error', (err: Error) => { late = err; });
  try {
    await withTimeout(TEST_TIMEOUT_MS, (async () => {
      await client.connect();
      await client.logout();
    })(), () => client.close());
    if (late) throw late;
    return { ok: true };
  } catch (err) {
    client.close();
    return { ok: false, error: describeError(err, 'IMAP', s.host, s.port) };
  }
}

async function testSmtp(s: AccountSettings['smtp'], tls: ConnectionOptions): Promise<ConnectionTest['smtp']> {
  const transport = smtpTransport(s, tls, TEST_TIMEOUT_MS);
  try {
    await withTimeout(TEST_TIMEOUT_MS, transport.verify(), () => transport.close());
    return { ok: true };
  } catch (err) {
    return { ok: false, error: describeError(err, 'SMTP', s.host, s.port) };
  } finally {
    transport.close();
  }
}
