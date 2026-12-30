# THE GOSPEL

> **Avoid sensory and information overload. Do not show the user information unless it is
> directly relevant to the exact task they are doing right now.**

This is the purpose of reemail. It is not a style preference and it does not get traded off
against features. Every screen, default, notification, label and line of copy is judged
against it first. If a change puts something in front of the user that they do not need for
the task in front of them, the change is wrong, however useful it seems.

When in doubt, leave it out and make it one keystroke away.

What that means in practice:

- **One task per screen.** Deciding what to do next, sorting one email, working through one
  bucket, reading one email, writing one reply. Never two at once.
- **No lists of new mail.** Buckets are large squares or cards. New mail is sorted one at a
  time, or as a handful of large cards. A scrolling inbox of subjects is the thing this
  product exists to replace.
- **Inside a bucket, a list.** The owner's call (round two): once you open a bucket you see
  everything in it as a calm list, sorted by action date (then received date), with received
  date as the other sort. **Nothing opens by itself**: not on entering a bucket, and not the
  next one after you deal with one. You go back to the list.
- **No badge soup.** A number appears only where it answers "what should I do now?".
- **Metadata is hidden by default.** Addresses, exact timestamps, recipients, attachments and
  older messages in a thread sit behind a disclosure. One exception, the owner's call (round
  three): **a sender is always shown with their real address**, never only the name they claim,
  so a "bank" email from some other domain shows it plainly.
- **Chrome appears when reached for.** The account sidebar is not on screen until asked for.
- **Calm motion, calm colour, calm words.** Respect `prefers-reduced-motion`. No alarm red
  except, sparingly, for things that are really overdue. No shame language ("carried over",
  not "LATE").
- **Everything ends.** Every flow has a finished state. Nothing is infinite.
- **Everything is undoable**, and the UI says so, without countdown timers.

# reemail

An email client for ADHD brains. Two shells around one app:

- **Webmail**: people bring their own mail accounts (IMAP to read, SMTP to send).
- **Desktop**: the same UI in Electron or similar.

The product, as the owner described it:

- A **sidebar that disappears**, for switching between email accounts.
- Mail is **triaged into buckets**, shown as large squares/cards, never big lists. Buckets
  belong to one mail account, and nobody starts with any: the owner makes their own (round three).
- Triage is easy: into a bucket, with an **optional due date**. Or reply on the spot, or turn
  the email into a **todo** (with an optional date) and be done with the email.
- You then **go through a bucket**, again without overload.
- **"Waiting on email from X"**: you say who you are waiting on, and when their mail arrives
  it is put **front and centre**.

## Where the project is

The owner chose **Ink** (`mockups/10-ink/`) and asked for it to be built for real (Dec 2026).
The real app is being built now:

- `server/`: the self-hosted reemail server. TypeScript on Node 26, SQLite (`node:sqlite`, one
  file), Fastify. It holds the mail accounts and all sorting state, syncs mail over IMAP,
  sends over SMTP, and serves the web app, the REST API (`/api`), an OpenAPI spec and an MCP
  server (`/mcp`) so people can set reemail up through their own agent with a short-lived token.
  `server/src/db.ts` (schema) and `server/src/types.ts` (API shapes) are the contract.
- `web/`: the Ink interface as the real web app, served by the server.
  **Caching (rule):** the server sends `index.html` no-cache and adds `?v=<hash of the file>` to every local
  `<script src>` and `<link href>` in it, and a file asked for with its current `?v=` is kept for a year
  (`server/src/http/web.ts`). So a deploy busts exactly the files it changed. Load web files from `index.html`
  with plain local addresses and never write a `?v=` by hand. A file loaded any other way (from JS, from CSS) is
  not versioned, and Cloudflare lets browsers keep it for up to four hours after a deploy changes it.
- `desktop/`: Electron apps for macOS, Windows and Linux. They talk to the same server, so
  sorting done on one machine shows on every other one.
- `tools/import-mailspring.mjs`: imports accounts (and their passwords) from Mailspring.
- Runs on a small box shared with other services (keep the server lean), reached over
  Tailscale only. Where the owner's own copy runs is not in this repo: it is in the site config,
  `~/.config/reemail/site.env`, with notes for agents in `~/.config/reemail/NOTES.md` (read both
  before deploying; see "This repo is public" below). Setting up through an agent is switched off for now.

**What reemail reads.** INBOX and Sent, the account's Junk folder (shown only by Check spam), and
any other folder the owner switches on for the account, whose mail is sorted like INBOX's and stays
in its folder. Nothing is hidden (the owner, 2026-12-02): mail in INBOX is mail received even from
your own address. Mail you sent is sorted only when it went to one of your own addresses (To or Cc):
a thread started by mail you sent only to others is filed as Done, and a reply brings it back as
new mail (the owner, 2026-12-03).

**Where sorting lives, and what reemail changes on the mail servers.** Buckets, action dates,
done, bin, kick, todos and waiting-on live in reemail's database. reemail reads mailboxes
read-only (IMAP `EXAMINE`, `BODY.PEEK`) and changes the mail servers in exactly these ways:
it appends each email it sends (reply, forward, new) to the Sent folder; marking a thread Done
moves its INBOX messages to the account's Archive folder and Bin moves them to its Trash folder
(undo moves them back, and so does taking a thread out of the Bin any other way); Not spam moves
an email from the account's Junk folder to INBOX (undo moves it back); and mail read
in reemail (opened, or sorted while unread) gets `\Seen` on the server. Those changes are queued
in the database (`mail_changes`) and made only by `server/src/mail/changes.ts`, by UID, moves with
`UID MOVE`, or with UID COPY, STORE and `UID EXPUNGE` on a server without MOVE, and never with a
plain `EXPUNGE`; `server/test/mail-readonly.test.ts` fails on anything else. Mail is sent for
real over SMTP from the owner's business accounts, so code that sends is held to a high bar and
tests send only to a local test SMTP server, never to a real address. Tests of the server
changes use only the fake IMAP server in `server/test/`.

**The desktop contract level.** `desktop/src/compat.json` holds one number that both the server
(`GET /api/compat`) and the desktop apps are built with. A desktop app opens a server only when the
two match, and otherwise refuses and says which side to update (an older app offers its update).
**Bump it on any change that breaks a desktop app already out there, or that a desktop app needs a
newer server for**, and add a line below in the same commit. A server without `/api/compat` counts as
level 0.

| Level | Date | What broke |
| --- | --- | --- |
| 1 | 2026-12-02 | First level: `GET /api/compat` exists. |

The mockups stay as they are, for reference:

- Open `mockups/index.html` in a browser (works from `file://`; never start a server for it).
- `mockups/README.md` documents the shared fake backend (`window.RE` in `mockups/shared/core.js`),
  what every mockup must do, and how to add one.
- Each mockup is one self-contained `mockups/<n>-<name>/index.html`: plain HTML, CSS and
  classic scripts. No ES modules, no npm.

## Real mail on disk

`mockups/shared/seed.local.js` is the owner's **real mail**, imported read-only from their
local Mailspring database by `uv run tools/import_mailspring.py`. It contains other people's
names, addresses and messages.

- It is gitignored. Never commit it, never paste its contents into a commit message, issue,
  PR or any outside service, and never publish a page or a screenshot that shows it.
- Anything that leaves this machine uses `mockups/shared/seed.sample.js` (invented mail).
- The importer must stay read-only against Mailspring (`mode=ro`).
- `.dev/` holds a local development server's data: real mail, encrypted account passwords and
  the key that decrypts them (`.dev/env`). It is gitignored and the same rules apply.

## This repo is public: none of the owner's own setup goes in it

reemail's code is public. Its history was rewritten on 2026-12-03 to take the owner's own setup out of
every commit, and it must not come back. Anything committed is public for good: a later commit that
removes it leaves it in history, and taking it out again means another rewrite and force-push.

**What counts as the owner's setup** (never in a tracked file, a commit message, a branch or tag name,
a PR, an issue, a CI log line, or a test fixture):

- Host names, IP addresses and SSH logins of the owner's machines: anything on the tailnet (any
  `*.ts.net` name, any `100.64.0.0/10` address), the prod VM, the mail box, the update host, and
  usernames on them.
- The owner's own domains and the addresses of their running copies: their reemail server, their update
  server, and anything else under their domains.
- How their boxes are run: which mail server, backup tool or storage they use, the names of their
  scripts and systemd units, notification channels, RAM sizes, OS versions and time zones.
- Their other projects and products by name, and paths on their machines (`~/git/...`,
  `/Users/...`, `/home/...`).
- Their real names, email addresses, mail accounts, bucket names, contacts and mail: everything in
  "Real mail on disk" above.
- Credentials of any kind (these were never in the repo; keep it that way).

**Where it goes instead.**

- Values a script needs go in the site config `~/.config/reemail/site.env`, which every script reads,
  required, with no defaults (`deploy/site.env.example` lists the settings, with `example.com` and
  `example.net` placeholders). A new setting gets a placeholder line in `site.env.example` and a real one
  in the owner's `site.env`, and the script fails loudly when it is missing. Never hard-code a fallback
  value.
- Values CI needs go in the repository's Actions variables (`vars.*`, e.g. `UPDATE_BASE_URL`) or secrets,
  never in the workflow file.
- Context an agent needs about the owner's own copy (which box, what else runs there) goes in
  `~/.config/reemail/NOTES.md`, never in this file or the README.
- Examples in code, docs, tests and sample mail use `example.com`, `example.net`, `example.org`,
  `.example`, `.test` or `.invalid` names, and invented people.

**Before every commit**, check the staged diff and the message against the owner's own values (the
check reads them from the private files, so it never writes them anywhere):

```
sed -n 's/^[A-Z_]*=//p' ~/.config/reemail/site.env | sed 's/[[:space:]]*#.*//' | tr -d "'\"" | tr '@/: ' '\n\n\n\n' \
  | grep -E '^[A-Za-z0-9].{3,}' | grep -vxE 'https?|usr|local|s?bin|etc|home|var|opt' \
  | sort -u > "${TMPDIR:-/tmp}/reemail-private"
git diff --cached | grep -inF -f "${TMPDIR:-/tmp}/reemail-private"     # must print nothing
git diff --cached | grep -inE '\.ts\.net|\b100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.|/Users/[a-z]|/home/[a-z]' \
  | grep -v 'example\.ts\.net'                                          # must print nothing
```

The second check also flags this section's own lines when you edit it; that hit is expected. Also read
the commit message for the same things. A hit means: take the value out, put it in
`site.env`, `NOTES.md` or an Actions variable, and check again. If something already went out in a
pushed commit, stop and tell the owner; do not try to fix it with a follow-up commit.

**Commit identity.** Commits are authored as `Chris Esposito <22040436+EspoTek@users.noreply.github.com>`
(set in this repo's git config). Never commit with a machine's hostname address or the owner's own
email address; check `git config user.email` in a new clone or worktree before the first commit.
