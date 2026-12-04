// The database: one SQLite file. The schema below is the contract between the server modules.
//
// Ownership of writes:
//   auth/, api/ and state/ (the core)  users, sessions, tokens, mail_accounts, buckets, waits, todos, uploads, history,
//                                      and the triage columns of threads (status, bucket_id, due, kicked_at, unread).
//   mail/ (the mail engine)            messages, folder_sync, sync columns of mail_accounts, and on ingest:
//                                      new threads, threads' summary columns, unread=1, done->inbox, wait arrivals.
//   mail_changes and messages.moved_from: the core queues changes to make on the mail server (moves for Done, Bin and
//   undo; \Seen for mail read in reemail) in the same transaction as the action or the undo; the mail engine makes
//   them and keeps messages' locations. The mail engine also writes messages' parsed columns when it reads them again.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { hueExistingBuckets } from './state/hues.ts';
import { fileSentToOthers, receiveOwnAddressMail } from './mail/ingest.ts';

export type DB = DatabaseSync;

/**
 * One step of the schema: SQL, or a function for a step that needs code (it runs in the same transaction), or a step
 * that rebuilds tables other tables point at. That one runs with foreign keys off, as SQLite's procedure for changing a
 * table asks (https://sqlite.org/lang_altertable.html#otheralter): with them on, dropping the old table would delete
 * every row that points at it (ON DELETE CASCADE). The keys are checked before it commits.
 */
export type Migration = string | ((db: DB) => void) | { rebuildsTables: (db: DB) => void };

export const MIGRATIONS: Migration[] = [
  `
  CREATE TABLE users (
    id            TEXT PRIMARY KEY,
    email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name          TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at    INTEGER NOT NULL
  );

  -- Browser and desktop sign-ins (cookie). Only the token hash is stored.
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    user_agent TEXT NOT NULL
  );

  -- Tokens for agents and tools (Bearer). kind: 'setup' (one-time refresh token shown to the user),
  -- 'refresh' (rotating), 'access' (short-lived). 'claim' is the one-time owner setup link printed at first start.
  -- scope: 'setup' (accounts, buckets, status; no mail content, no sending) | 'full'.
  CREATE TABLE tokens (
    token_hash TEXT PRIMARY KEY,
    user_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL CHECK (kind IN ('claim', 'setup', 'refresh', 'access')),
    scope      TEXT NOT NULL CHECK (scope IN ('setup', 'full')),
    label      TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at    INTEGER
  );

  CREATE TABLE mail_accounts (
    id                 TEXT PRIMARY KEY,
    user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    email              TEXT NOT NULL,
    name               TEXT NOT NULL,          -- the sender name on outgoing mail
    position           INTEGER NOT NULL,
    imap_host          TEXT NOT NULL,
    imap_port          INTEGER NOT NULL,
    imap_tls           TEXT NOT NULL CHECK (imap_tls IN ('tls', 'starttls')),
    imap_username      TEXT NOT NULL,
    imap_password_enc  TEXT NOT NULL,
    smtp_host          TEXT NOT NULL,
    smtp_port          INTEGER NOT NULL,
    smtp_tls           TEXT NOT NULL CHECK (smtp_tls IN ('tls', 'starttls')),
    smtp_username      TEXT NOT NULL,
    smtp_password_enc  TEXT NOT NULL,
    created_at         INTEGER NOT NULL,
    -- written by the mail engine
    sync_state         TEXT NOT NULL CHECK (sync_state IN ('new', 'syncing', 'ok', 'error')),
    sync_error         TEXT,
    last_sync_at       INTEGER,
    sent_path          TEXT,                   -- the server's Sent folder, found at first sync
    UNIQUE (user_id, email)
  );

  -- Per folder sync position. role: 'inbox' | 'sent'.
  CREATE TABLE folder_sync (
    account_id  TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    path        TEXT NOT NULL,
    role        TEXT NOT NULL CHECK (role IN ('inbox', 'sent')),
    uidvalidity INTEGER NOT NULL,
    last_uid    INTEGER NOT NULL,
    PRIMARY KEY (account_id, path)
  );

  CREATE TABLE threads (
    id             TEXT PRIMARY KEY,
    user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id     TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    -- summary, kept by the mail engine: the latest message from someone else
    subject        TEXT NOT NULL,
    from_name      TEXT NOT NULL,
    from_email     TEXT NOT NULL,
    date           INTEGER NOT NULL,          -- ms, latest message (either direction)
    snippet        TEXT NOT NULL,
    has_incoming   INTEGER NOT NULL,          -- 0 while the thread only holds mail you sent: hidden from the UI
    -- triage, kept by the core (local to reemail; never written to the mail server)
    status         TEXT NOT NULL CHECK (status IN ('inbox', 'bucket', 'done', 'trash')),
    bucket_id      TEXT REFERENCES buckets(id) ON DELETE SET NULL,
    due            TEXT,                      -- 'YYYY-MM-DD' action date
    kicked_at      INTEGER,                   -- kicked to the bottom of its bucket's list
    unread         INTEGER NOT NULL,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL
  );
  CREATE INDEX threads_user_status ON threads (user_id, status);

  CREATE TABLE messages (
    id               TEXT PRIMARY KEY,
    account_id       TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    thread_id        TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    folder_path      TEXT NOT NULL,           -- where it was found ('' for a reply sent from reemail before it is seen in Sent)
    uidvalidity      INTEGER NOT NULL,
    uid              INTEGER NOT NULL,         -- 0 for a reply sent from reemail before it is seen in Sent
    message_id       TEXT NOT NULL,            -- the Message-ID header, without angle brackets
    in_reply_to      TEXT,
    references_json  TEXT NOT NULL,            -- JSON array of Message-IDs
    subject          TEXT NOT NULL,
    from_name        TEXT NOT NULL,
    from_email       TEXT NOT NULL,
    to_json          TEXT NOT NULL,            -- JSON [{ name, email }]
    cc_json          TEXT NOT NULL,
    date             INTEGER NOT NULL,         -- ms
    body_text        TEXT NOT NULL,            -- plain text; HTML mail converted
    snippet          TEXT NOT NULL,
    attachments_json TEXT NOT NULL,            -- JSON [{ filename, contentType, size }]
    mine             INTEGER NOT NULL,         -- yours: found in Sent, or sent from reemail (mail in INBOX never is)
    created_at       INTEGER NOT NULL
  );
  CREATE INDEX messages_thread ON messages (thread_id, date);
  CREATE INDEX messages_msgid ON messages (account_id, message_id);
  CREATE UNIQUE INDEX messages_uid ON messages (account_id, folder_path, uidvalidity, uid) WHERE uid > 0;

  CREATE TABLE buckets (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    position   INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  -- "Waiting on email from X".
  CREATE TABLE waits (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    who        TEXT NOT NULL,
    email      TEXT,
    note       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    thread_id  TEXT REFERENCES threads(id) ON DELETE SET NULL,
    arrived_at INTEGER,
    acked      INTEGER NOT NULL
  );

  -- One row per undoable step. inverse_json restores exactly the rows and columns the step changed.
  CREATE TABLE undo_log (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label        TEXT NOT NULL,
    inverse_json TEXT NOT NULL,
    created_at   INTEGER NOT NULL
  );
  `,
  // 2 (mail engine): Reply-To for replies, the reverse threading lookup (a reply stored before the
  // message it answers), and the replies sent from reemail whose copy in Sent is not confirmed yet.
  `
  ALTER TABLE messages ADD COLUMN reply_to_json TEXT;   -- JSON [{ name, email }] from Reply-To; NULL when the header is absent
  CREATE INDEX messages_in_reply_to ON messages (account_id, in_reply_to);

  CREATE TABLE sent_copies (
    account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,             -- without angle brackets, as in messages.message_id
    raw        BLOB NOT NULL,             -- the exact message that went out over SMTP
    due_at     INTEGER NOT NULL,          -- when to look for it in Sent (some servers file SMTP mail there themselves)
    PRIMARY KEY (account_id, message_id)
  );
  `,
  // 3: Done archives on the mail server. Marking a thread Done moves its INBOX messages to the account's Archive
  // folder, and undo moves them back. This is the one change reemail makes on the server besides filing replies in Sent.
  `
  ALTER TABLE mail_accounts ADD COLUMN archive_path TEXT;  -- the Archive folder, found at connect; NULL when the server has none
  -- The folder Done archived this message from, while undo of that Done would bring it back. Set when Done queues the
  -- move; cleared when undo queues the move back, or when a new reply takes the thread out of Done (it stays archived).
  ALTER TABLE messages ADD COLUMN archived_from TEXT;

  -- Moves still to make on the server, worked through in id order per account. A NULL path is the account's
  -- Archive folder (mail_accounts.archive_path, looked up when the move is made); the other end is a real path.
  -- After a move the message row holds its new folder and UID. If the server does not say the new UID and the
  -- message cannot be found by its Message-ID, the row holds the new folder with uid 0 (as a reply not yet seen in Sent).
  CREATE TABLE archive_moves (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id  TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    message_row TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    from_path   TEXT,
    to_path     TEXT,
    attempts    INTEGER NOT NULL,
    last_error  TEXT,
    started_at  INTEGER,                  -- set just before the server is asked; a started move is never cancelled
    created_at  INTEGER NOT NULL,
    CHECK ((from_path IS NULL) <> (to_path IS NULL))
  );
  CREATE INDEX archive_moves_account ON archive_moves (account_id, id);
  CREATE INDEX archive_moves_message ON archive_moves (message_row, id);
  `,
  // 4 (round three): emails read again with a better parser, Bin moving mail to Trash, read flags on the server,
  // todos, and attachments to send.
  `
  -- A sentence when reemail could not read the email fully (no sender address, or not readable at all and stored as
  -- it arrived); NULL for normal mail.
  ALTER TABLE messages ADD COLUMN problem TEXT;
  -- 1 when the email has an HTML version (it can be shown as sent). Rows from before this migration get 0 until the
  -- mail engine reads them again (parsed_with below).
  ALTER TABLE messages ADD COLUMN has_html INTEGER NOT NULL DEFAULT 0;
  -- The version of the parser (PARSER_VERSION in src/mail/parse.ts) that made body_text, snippet, attachments_json,
  -- problem and has_html. The mail engine reads messages made by an older one again from the server. 0: from before this migration.
  ALTER TABLE messages ADD COLUMN parsed_with INTEGER NOT NULL DEFAULT 0;
  -- The folder Done or Bin moved this message from, while it may be moved back there (see mail_changes).
  ALTER TABLE messages RENAME COLUMN archived_from TO moved_from;

  -- The Trash folder, found at connect (\\Trash, else a common name); NULL when the server has none.
  ALTER TABLE mail_accounts ADD COLUMN trash_path TEXT;

  -- Changes still to make on the mail server, worked through in id order per account (replaces archive_moves):
  --   'move'  Done moves a thread's INBOX mail to Archive, Bin moves it to Trash, and undo moves it back. Each end of a
  --           move is a real folder path, or the account's Archive or Trash folder (looked up when the move is made).
  --   'seen'  set \\Seen on the message wherever it is by then (a thread was opened or sorted while unread).
  CREATE TABLE mail_changes (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id   TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    message_row  TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    kind         TEXT NOT NULL CHECK (kind IN ('move', 'seen')),
    from_path    TEXT,
    from_special TEXT CHECK (from_special IN ('archive', 'trash')),
    to_path      TEXT,
    to_special   TEXT CHECK (to_special IN ('archive', 'trash')),
    attempts     INTEGER NOT NULL,
    last_error   TEXT,
    started_at   INTEGER,                 -- set just before the server is asked; a started change is never cancelled
    created_at   INTEGER NOT NULL,
    CHECK (CASE kind
      WHEN 'seen' THEN from_path IS NULL AND from_special IS NULL AND to_path IS NULL AND to_special IS NULL
      ELSE (from_path IS NULL) <> (from_special IS NULL) AND (to_path IS NULL) <> (to_special IS NULL) END)
  );
  INSERT INTO mail_changes (id, account_id, message_row, kind, from_path, from_special, to_path, to_special, attempts, last_error, started_at, created_at)
    SELECT id, account_id, message_row, 'move',
           from_path, CASE WHEN from_path IS NULL THEN 'archive' END,
           to_path, CASE WHEN to_path IS NULL THEN 'archive' END,
           attempts, last_error, started_at, created_at
    FROM archive_moves;
  DROP TABLE archive_moves;
  CREATE INDEX mail_changes_account ON mail_changes (account_id, id);
  CREATE INDEX mail_changes_message ON mail_changes (message_row, id);

  -- The todo list. Belongs to the person, not to an account. done_at: ticked off (it leaves the list).
  CREATE TABLE todos (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    text       TEXT NOT NULL,
    due        TEXT,                                                    -- 'YYYY-MM-DD'
    thread_id  TEXT REFERENCES threads(id) ON DELETE SET NULL,          -- the email it was made from
    account_id TEXT REFERENCES mail_accounts(id) ON DELETE SET NULL,    -- that email's account
    created_at INTEGER NOT NULL,
    done_at    INTEGER
  );
  CREATE INDEX todos_user ON todos (user_id, done_at);

  -- Files uploaded to attach to an email, until it is sent (then deleted) or for a day.
  CREATE TABLE uploads (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size         INTEGER NOT NULL,
    data         BLOB NOT NULL,
    created_at   INTEGER NOT NULL
  );
  CREATE INDEX uploads_user ON uploads (user_id, created_at);

  -- Buckets belong to one mail account (owner, 2026-12-01), and their positions run 0..n-1 within it. The column is
  -- added rather than the table rebuilt, because dropping buckets would set every thread's bucket_id to NULL; the
  -- triggers below make it required.
  ALTER TABLE buckets ADD COLUMN account_id TEXT REFERENCES mail_accounts(id) ON DELETE CASCADE;
  -- Each bucket that threads point at (any status) goes to the account of those threads: the first such account (in
  -- account order) keeps the row, every other account gets a copy and its threads point at the copy. Unused buckets go.
  UPDATE buckets SET account_id = (
    SELECT a.id FROM mail_accounts a
    WHERE a.id IN (SELECT t.account_id FROM threads t WHERE t.bucket_id = buckets.id)
    ORDER BY a.position, a.created_at, a.id LIMIT 1);
  CREATE TEMP TABLE bucket_copies AS
    SELECT p.bucket_id, p.account_id, lower(hex(randomblob(9))) AS copy_id
    FROM (SELECT t.bucket_id, t.account_id FROM threads t JOIN buckets b ON b.id = t.bucket_id
          WHERE t.account_id <> b.account_id GROUP BY t.bucket_id, t.account_id) p;
  INSERT INTO buckets (id, user_id, name, position, created_at, account_id)
    SELECT c.copy_id, b.user_id, b.name, b.position, b.created_at, c.account_id
    FROM bucket_copies c JOIN buckets b ON b.id = c.bucket_id;
  UPDATE threads SET bucket_id = (
    SELECT c.copy_id FROM bucket_copies c WHERE c.bucket_id = threads.bucket_id AND c.account_id = threads.account_id)
  WHERE EXISTS (SELECT 1 FROM bucket_copies c WHERE c.bucket_id = threads.bucket_id AND c.account_id = threads.account_id);
  DROP TABLE bucket_copies;
  DELETE FROM buckets WHERE account_id IS NULL;
  UPDATE buckets SET position = (
    SELECT n.position FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY account_id ORDER BY position, created_at, id) - 1 AS position
                            FROM buckets) n
    WHERE n.id = buckets.id);
  CREATE TRIGGER buckets_account_required_insert BEFORE INSERT ON buckets WHEN NEW.account_id IS NULL
    BEGIN SELECT RAISE(ABORT, 'buckets.account_id is required'); END;
  CREATE TRIGGER buckets_account_required_update BEFORE UPDATE OF account_id ON buckets WHEN NEW.account_id IS NULL
    BEGIN SELECT RAISE(ABORT, 'buckets.account_id is required'); END;
  CREATE INDEX buckets_account ON buckets (account_id, position);

  -- The undo and redo lists (src/state/history.ts), replacing undo_log. Its steps were recorded in an older form and
  -- may name buckets the lines above changed, so they go with it. changes_json: what the step changed
  -- (src/state/step.ts); place_json: where the app was when the step was taken, stored for the app and never read here.
  DROP TABLE undo_log;
  CREATE TABLE history (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    list         TEXT NOT NULL CHECK (list IN ('undo', 'redo')),
    label        TEXT NOT NULL,
    place_json   TEXT NOT NULL,
    changes_json TEXT NOT NULL,
    created_at   INTEGER NOT NULL
  );
  CREATE INDEX history_user ON history (user_id, list, id);
  `,

  // 5: every bucket has a hue (src/state/hues.ts), required like its account. Existing buckets get theirs here.
  (db) => {
    db.exec(`
      ALTER TABLE buckets ADD COLUMN hue INTEGER CHECK (hue >= 0 AND hue < 360);
      CREATE TRIGGER buckets_hue_required_insert BEFORE INSERT ON buckets WHEN NEW.hue IS NULL
        BEGIN SELECT RAISE(ABORT, 'buckets.hue is required'); END;
      CREATE TRIGGER buckets_hue_required_update BEFORE UPDATE OF hue ON buckets WHEN NEW.hue IS NULL
        BEGIN SELECT RAISE(ABORT, 'buckets.hue is required'); END;
    `);
    hueExistingBuckets(db);
  },

  // 6 (owner, 2026-12-02: reemail hides nothing): mail in INBOX is mail you received, even from your own address (you
  // send yourself mail, and shops send their order notifications in your name), and a thread that holds only your own
  // mail is no longer hidden, so has_incoming goes.
  (db) => {
    receiveOwnAddressMail(db, Date.now());
    db.exec('ALTER TABLE threads DROP COLUMN has_incoming;');
  },

  // 7 (owner, 2026-12-02): other folders and spam. A thread can be in spam: mail found in the account's Junk folder,
  // shown by Check spam and taken out of it with Not spam. account_folders: the folders besides INBOX the owner switched
  // on for an account, whose mail is sorted like INBOX's. folder_sync gains their roles, 'folder' and 'junk'.
  {
    rebuildsTables: (db) => db.exec(`
      CREATE TABLE threads_new (
        id             TEXT PRIMARY KEY,
        user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        account_id     TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
        -- summary, kept by the mail engine: the latest message from someone else (your own when there is none)
        subject        TEXT NOT NULL,
        from_name      TEXT NOT NULL,
        from_email     TEXT NOT NULL,
        date           INTEGER NOT NULL,          -- ms, latest message (either direction)
        snippet        TEXT NOT NULL,
        -- triage, kept by the core (local to reemail; never written to the mail server). 'spam': in the Junk folder.
        status         TEXT NOT NULL CHECK (status IN ('inbox', 'bucket', 'done', 'trash', 'spam')),
        bucket_id      TEXT REFERENCES buckets(id) ON DELETE SET NULL,
        due            TEXT,                      -- 'YYYY-MM-DD' action date
        kicked_at      INTEGER,                   -- kicked to the bottom of its bucket's list
        unread         INTEGER NOT NULL,
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL
      );
      INSERT INTO threads_new (id, user_id, account_id, subject, from_name, from_email, date, snippet, status, bucket_id, due,
                               kicked_at, unread, created_at, updated_at)
        SELECT id, user_id, account_id, subject, from_name, from_email, date, snippet, status, bucket_id, due,
               kicked_at, unread, created_at, updated_at FROM threads;
      DROP TABLE threads;
      ALTER TABLE threads_new RENAME TO threads;
      CREATE INDEX threads_user_status ON threads (user_id, status);

      -- Per folder sync position. role: 'inbox', 'sent', 'folder' (one the owner switched on) or 'junk'.
      CREATE TABLE folder_sync_new (
        account_id  TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
        path        TEXT NOT NULL,
        role        TEXT NOT NULL CHECK (role IN ('inbox', 'sent', 'folder', 'junk')),
        uidvalidity INTEGER NOT NULL,
        last_uid    INTEGER NOT NULL,
        PRIMARY KEY (account_id, path)
      );
      INSERT INTO folder_sync_new SELECT account_id, path, role, uidvalidity, last_uid FROM folder_sync;
      DROP TABLE folder_sync;
      ALTER TABLE folder_sync_new RENAME TO folder_sync;

      ALTER TABLE mail_accounts ADD COLUMN junk_path TEXT;  -- the Junk (spam) folder, found at connect; NULL when the server has none

      CREATE TABLE account_folders (
        account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
        path       TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, path)
      );
    `),
  },

  // 8 (owner, 2026-12-03): mail you sent only to others is not mail to sort. Threads in new mail holding only such mail
  // are filed as Done, where a reply brings them back; mail you sent to yourself stays in new mail.
  (db) => fileSentToOthers(db, Date.now()),

  // 9 (owner, 2026-12-03): the Everything home page shows only the buckets the owner puts on it, and none are on it to
  // start with. Each account's own home page still shows all of that account's buckets.
  `ALTER TABLE buckets ADD COLUMN on_everything_home INTEGER NOT NULL DEFAULT 0 CHECK (on_everything_home IN (0, 1));`,

  // 10 (owner, 2026-12-04): optional two-step sign-in with an authenticator app (auth/twostep.ts).
  `
  ALTER TABLE users ADD COLUMN totp_secret TEXT;        -- the app's secret, encrypted with the server key; NULL: two-step sign-in is off
  ALTER TABLE users ADD COLUMN totp_last_step INTEGER;  -- the 30-second step of the last code accepted, so a code works once
  -- One-time recovery codes for when the phone is lost. Only the hash is kept. A used code stays, with used_at set, so
  -- typing it again can be told apart from a mistyped one.
  CREATE TABLE recovery_codes (
    code_hash TEXT PRIMARY KEY,
    user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    used_at   INTEGER
  );
  `,
];

/** Run one migration (inside the caller's transaction). */
export function runMigration(db: DB, m: Migration): void {
  if (typeof m === 'string') db.exec(m);
  else if (typeof m === 'function') m(db);
  else m.rebuildsTables(db);
}

export function openDb(dataDir: string): DB {
  const db = new DatabaseSync(join(dataDir, 'reemail.sqlite'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

/** An in-memory database with the full schema, for tests. */
export function openMemoryDb(): DB {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  migrate(db);
  return db;
}

export function migrate(db: DB): void {
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  for (let v = version; v < MIGRATIONS.length; v++) {
    const m = MIGRATIONS[v]!;
    const rebuilds = typeof m === 'object';
    const keysOn = (db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys === 1;
    // Outside the transaction: SQLite ignores this pragma inside one.
    if (rebuilds && keysOn) db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    runMigration(db, m);
    if (rebuilds) {
      const broken = db.prepare('PRAGMA foreign_key_check').all();
      if (broken.length > 0) {
        db.exec('ROLLBACK');
        throw new Error(`reemail: migration ${v + 1} left ${broken.length} broken foreign keys: ${JSON.stringify(broken.slice(0, 5))}`);
      }
    }
    db.exec(`PRAGMA user_version = ${v + 1}`);
    db.exec('COMMIT');
    if (rebuilds && keysOn) db.exec('PRAGMA foreign_keys = ON');
  }
}

/** Run fn in a transaction. node:sqlite is synchronous, so fn must be too. */
export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
