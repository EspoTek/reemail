// Request and response shapes, written once in zod. REST routes validate with the JSON Schema derived from
// them (and publish it in the OpenAPI document); MCP tools validate with the zod schemas themselves.
import { z } from 'zod';

/** JSON Schema (draft 7, as Fastify's ajv expects) for a zod schema. */
export function jsonSchema(schema: z.ZodType, io: 'input' | 'output' = 'input'): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, { target: 'draft-7', io });
  return rest;
}

/** Ids the client makes up for new waits and buckets, so it can show them before the server answers. */
export const ClientId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
  .describe('A new id made up by the client: 8 to 64 letters, digits, "-" or "_" (a UUID works).');
export const Ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('An action date, YYYY-MM-DD.');
const Id = z.string().min(1).max(128);
const Name = z.string().min(1).max(60);
const TodoText = z.string().min(1).max(500);

export const PersonSchema = z.strictObject({
  name: z.string().max(200).describe('The display name; may be empty.'),
  email: z.email().max(320),
});

/** What the user wrote, for a reply, a forward or a new email. */
export const DraftFields = {
  html: z.string().max(400_000).describe('The email body as HTML (sanitized on the server; inline images reference /api/uploads/<id>).'),
  to: z.array(PersonSchema).max(100),
  cc: z.array(PersonSchema).max(100),
  attachments: z.array(Id).max(50).describe('Upload ids from POST /api/uploads.'),
};

/** A reply or a forward also says the writer's time zone, which the quoted email's date is written in. */
export const QuotingDraftFields = {
  ...DraftFields,
  timeZone: z.string().min(1).max(64)
    .describe('The writer\'s IANA time zone, e.g. Europe/Paris: the quoted email\'s date is written in it. 400 when it is not one.'),
};

const Server = z.strictObject({
  host: z.string().min(1).max(255).describe('Server host name, e.g. imap.example.com.'),
  port: z.number().int().min(1).max(65535),
  tls: z.enum(['tls', 'starttls']).describe('"tls" for implicit TLS (IMAP 993, SMTP 465), "starttls" to upgrade a plain connection (IMAP 143, SMTP 587).'),
  username: z.string().min(1).max(320),
  password: z.string().min(1).max(1024).describe('Ask the user for it. It is stored encrypted and never returned.'),
});

export const AccountSettings = z.strictObject({
  email: z.email().max(320).describe('The mail address of the account.'),
  name: z.string().min(1).max(200).describe('The sender name shown on mail sent from this account.'),
  imap: Server.describe('Incoming mail (IMAP). reemail only reads from it.'),
  smtp: Server.describe('Outgoing mail (SMTP), used when the user replies from reemail.'),
});

export const AccountPatch = z.strictObject({
  email: z.email().max(320).optional(),
  name: z.string().min(1).max(200).optional(),
  imap: Server.partial().optional().describe('Only the IMAP settings that change. Changing any re-tests the connection.'),
  smtp: Server.partial().optional().describe('Only the SMTP settings that change. Changing any re-tests the connection.'),
});

export const IdParam = z.strictObject({ id: Id });

export const DiscoverQuery = z.strictObject({ email: z.email().max(320) });

export const BucketName = z.strictObject({ name: Name.describe('The bucket name, e.g. "Reply" or "Invoices".') });
export const NewBucket = BucketName.extend({ accountId: Id.describe('The mail account the bucket is for: each account has its own buckets.') });
export const BucketsQuery = z.strictObject({ accountId: Id.optional().describe('Only the buckets of this mail account.') });

export const Action = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('triage'), threadId: Id, bucketId: Id, due: Ymd.nullable() }),
  z.strictObject({ type: z.literal('setDue'), threadId: Id, due: Ymd.nullable() }),
  z.strictObject({ type: z.literal('done'), threadId: Id }),
  z.strictObject({ type: z.literal('trash'), threadId: Id }),
  z.strictObject({ type: z.literal('untriage'), threadId: Id }),
  z.strictObject({ type: z.literal('notSpam'), threadId: Id }),
  z.strictObject({ type: z.literal('kick'), threadId: Id }),
  z.strictObject({
    type: z.literal('addWaiting'), id: ClientId, accountId: Id,
    who: z.string().min(1).max(200), email: z.string().max(320).nullable(), note: z.string().max(500),
  }),
  z.strictObject({ type: z.literal('waitOnThread'), id: ClientId, threadId: Id }),
  z.strictObject({ type: z.literal('removeWaiting'), waitId: Id }),
  z.strictObject({ type: z.literal('ackArrival'), waitId: Id }),
  z.strictObject({ type: z.literal('addBucket'), id: ClientId, accountId: Id, name: Name }),
  z.strictObject({ type: z.literal('renameBucket'), bucketId: Id, name: Name }),
  z.strictObject({ type: z.literal('deleteBucket'), bucketId: Id }),
  z.strictObject({ type: z.literal('moveBucket'), bucketId: Id, position: z.number().int().min(0).max(10_000) }),
  z.strictObject({ type: z.literal('setOnEverythingHome'), bucketId: Id, on: z.boolean() }),
  z.strictObject({ type: z.literal('addTodo'), id: ClientId, text: TodoText, due: Ymd.nullable(), threadId: Id.nullable() }),
  z.strictObject({ type: z.literal('editTodo'), todoId: Id, text: TodoText }),
  z.strictObject({ type: z.literal('setTodoDue'), todoId: Id, due: Ymd.nullable() }),
  z.strictObject({ type: z.literal('completeTodo'), todoId: Id }),
  z.strictObject({ type: z.literal('deleteTodo'), todoId: Id }),
]);

export const ActionsBody = z.strictObject({
  label: z.string().min(1).max(120).describe('What undo will say it takes back, e.g. "Moved Invoice 42 to Reply".'),
  place: z.record(z.string(), z.unknown())
    .describe('Where the app was when the step was taken (at most 1 KB of JSON). Stored with the step and given back by undo and redo; the server never looks inside.'),
  actions: z.array(Action).min(1).max(500),
});

// ───── responses (agent-facing routes) ─────

export const AccountViewSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  short: z.string(),
  position: z.number(),
  syncState: z.enum(['new', 'syncing', 'ok', 'error']),
  syncError: z.string().nullable(),
  lastSyncAt: z.number().nullable(),
});

const TestPart = z.object({ ok: z.boolean(), error: z.string().optional() });
export const ConnectionTestSchema = z.object({ imap: TestPart, smtp: TestPart });

export const BucketViewSchema = z.object({ id: z.string(), accountId: z.string(), name: z.string(), position: z.number().describe('The order within its account, from 0.'),
  hue: z.number().int().describe('Its colour, as a hue in degrees on the OKLCH colour wheel. Picked when the bucket is made, as far as it can be from the hues of the user\'s other buckets.'),
  onEverythingHome: z.boolean().describe('Whether the bucket is shown on the home page of Everything, the view of all accounts at once. Only the buckets the user puts there are; each account\'s own home page shows all of its buckets.'),
});

const DiscoveredServer = z.object({ host: z.string(), port: z.number(), tls: z.enum(['tls', 'starttls']), username: z.string() });
export const DiscoveredSchema = z.object({
  source: z.enum(['autoconfig', 'ispdb', 'ispdb-mx']).describe('Where the settings came from: the domain\'s own autoconfig file, Thunderbird\'s ISPDB, or the ISPDB entry for the domain\'s mail host.'),
  url: z.string(),
  imap: DiscoveredServer,
  smtp: DiscoveredServer,
});

export const StatusSchema = z.object({
  version: z.string(),
  accounts: z.array(AccountViewSchema.extend({ threads: z.number().describe('Threads synced so far.') })),
  counts: z.object({
    newMail: z.number().describe('Threads waiting to be sorted.'),
    buckets: z.array(z.object({ id: z.string(), accountId: z.string(), name: z.string(), count: z.number() })),
  }),
});

export const UserSchema = z.object({
  id: z.string(), email: z.string(), name: z.string(),
  twoStep: z.object({ recoveryCodesLeft: z.number().int().describe('Recovery codes not used yet.') }).nullable()
    .describe('null when signing in asks only for the password; otherwise it also asks for a code from an authenticator app.'),
});

export const TokenResponse = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
  token_type: z.literal('Bearer'),
  expires_in: z.number().describe('Seconds until the access token expires.'),
  scope: z.enum(['setup', 'full']),
});

export const ErrorSchema = z.object({
  error: z.string().describe('What went wrong, as a sentence you can show the user.'),
  test: ConnectionTestSchema.optional().describe('With 422 from adding or changing an account: the connection test that failed.'),
});
