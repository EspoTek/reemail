// reemail changes the mail servers in three ways only: filing a copy of a sent reply in Sent, moving a thread's mail to
// Archive or Trash and back (Done, Bin, undo), and setting \Seen on mail read in reemail. This test fails if code under
// src/mail/ could do anything else: a call that flags, moves, copies, deletes or expunges mail, creates or renames
// folders, or opens a mailbox writable, outside the one APPEND and changes.ts's one move and one \Seen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const MAIL_DIR = join(import.meta.dirname, '..', 'src', 'mail');

const FORBIDDEN = [
  'messageFlagsAdd', 'messageFlagsRemove', 'messageFlagsSet', 'setFlagColor',
  'messageDelete', 'messageMove', 'messageCopy', 'expunge',
  'mailboxCreate', 'mailboxDelete', 'mailboxRename', 'mailboxSubscribe', 'mailboxUnsubscribe',
  // Opening a mailbox goes through getMailboxLock: read-only in examine(), read-write only in changes.ts for one change.
  'mailboxOpen', 'readOnly: false',
  // STORE, COPY, MOVE and friends as raw commands (exec( is checked separately, below).
  'run(\'STORE', 'run("STORE',
];

/**
 * changes.ts may call messageMove (UID MOVE, or UID COPY + UID STORE \Deleted + UID EXPUNGE with UIDPLUS) and
 * messageFlagsAdd (UID STORE +FLAGS), each once and in the one form checked below, and nothing else on the list. Both
 * take a set of UIDs (uidSet: UIDs joined with commas), the copies of one email in the open folder.
 */
const ALLOWED_IN_CHANGES = new Set(['messageMove', 'messageFlagsAdd']);

/** A regular expression's own exec (`/…/flags.exec(`), which runs no IMAP command; any other exec( is a raw command. */
const REGEX_EXEC = /\/[dgimsuyv]*\.exec\(/g;

function sources(): { file: string; text: string }[] {
  return readdirSync(MAIL_DIR, { recursive: true, encoding: 'utf8' })
    .filter(f => f.endsWith('.ts'))
    .map(f => ({ file: f, text: readFileSync(join(MAIL_DIR, f), 'utf8') }));
}

/** A file without its comment lines, to count what the code itself uses. */
const code = (text: string) => text.split('\n').filter(l => !/^\s*(\/\/|\/\*|\*)/.test(l)).join('\n');
const occurrences = (text: string, s: string) => text.split(s).length - 1;

test('no code under src/mail/ can change the mail server, except changes.ts moving mail and marking it read', () => {
  const files = sources();
  assert.ok(files.length >= 6, 'found the mail engine sources');
  for (const { file, text } of files) {
    for (const name of FORBIDDEN) {
      if (file === 'changes.ts' && ALLOWED_IN_CHANGES.has(name)) continue;
      assert.ok(!text.includes(name), `${file} mentions ${name}`);
    }
    assert.ok(!text.replace(REGEX_EXEC, '').includes('exec('), `${file} sends a raw IMAP command with exec(`);
  }

  const calls = (name: string) => files.flatMap(({ file, text }) =>
    [...text.matchAll(new RegExp(`\\.${name}\\(([^;]*?)\\)+;`, 'g'))].map(m => ({ file, args: m[1]! })));
  assert.deepEqual(calls('messageMove'), [{ file: 'changes.ts', args: 'uidSet(copies.uids), target, { uid: true }' }], 'one move, by UID, in changes.ts');
  assert.deepEqual(calls('messageFlagsAdd'), [{ file: 'changes.ts', args: "uidSet(copies.uids), ['\\\\Seen'], { uid: true }" }],
    'one flag change, \\Seen only, by UID, in changes.ts');
  const changes = code(files.find(f => f.file === 'changes.ts')!.text);
  for (const name of ALLOWED_IN_CHANGES) assert.equal(occurrences(changes, name), 1, `changes.ts uses ${name} only in that one call`);

  // The move is only reached once the server is known to have MOVE or UIDPLUS, so no plain EXPUNGE can be sent.
  assert.equal(occurrences(changes, 'moveOne('), 2, 'moveOne is defined once and called once');
  const check = changes.indexOf('if (!canMoveSafely(client)) return');
  assert.ok(check > 0 && check < changes.indexOf('await moveOne('), 'makeChanges refuses a server without MOVE or UIDPLUS before moving anything');
});

test('mailboxes are opened read-only except for one move or one \\Seen at a time, and the one APPEND files a reply in Sent', () => {
  const files = sources();
  const locks = files.flatMap(({ file, text }) => [...text.matchAll(/getMailboxLock\(([^)]*)\)/g)].map(m => ({ file, args: m[1]! })))
    .sort((a, b) => a.file.localeCompare(b.file) || a.args.localeCompare(b.args));
  assert.deepEqual(locks, [
    { file: 'changes.ts', args: 'msg.folder_path' },
    { file: 'changes.ts', args: 'source' },
    { file: 'sync.ts', args: 'path, { readOnly: true }' },
  ]);

  const appends = files.flatMap(({ file, text }) => [...text.matchAll(/client\.append\(([^)]*)\)/g)].map(m => ({ file, args: m[1]! })));
  assert.deepEqual(appends, [{ file: 'sync.ts', args: "path, raw, ['\\\\Seen']" }]);
  const sync = files.find(f => f.file === 'sync.ts')!.text;
  const appendAt = sync.indexOf('client.append(');
  assert.ok(appendAt > sync.indexOf('export function imapSentFolder('), 'the APPEND is inside imapSentFolder, which files sent replies');

  // Message sources are fetched with `source: true`, which ImapFlow sends as BODY.PEEK[] (it never sets \Seen).
  for (const { file, text } of files) assert.ok(!/bodyParts|BODY\[/.test(text), `${file} fetches body parts some other way`);
});
