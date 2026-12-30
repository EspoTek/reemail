<img src="web/favicon.svg" width="64" height="64" alt="">

# reemail

An email client for ADHD brains.

One rule: **do not show the user information unless it is directly relevant to the exact task
they are doing right now.**

- A sidebar that disappears, for switching between accounts.
- Mail sorted into buckets (each mail account has its own), shown as large squares, each with a
  colour of its own that its name, lines and texture are printed in (and the email, while it goes
  into that bucket), and dragged into any order; inside a bucket, a calm list sorted by action
  date, where nothing opens until you choose it, and kick sends one to the bottom.
- Optional action dates, and a todo list you can turn an email into while sorting.
- "Waiting on email from X": when it arrives, it is front and centre.
- Reply, reply all, forward and new email, with attachments and address suggestions; search
  across everything synced; undo and redo for every sorting step.

reemail is a self-hosted server plus apps. The server holds your mail accounts and all your
sorting, syncs mail over IMAP and sends over SMTP. The web app and the desktop apps (macOS,
Windows, Linux) all connect to it, so sorting done on one machine shows on every other one.
Sorting stays in reemail, and it reads your mailboxes read-only. It changes your mail server in
these ways only: it files a copy of each email it sends in your Sent folder; when you mark a
thread Done it moves that thread's mail from your inbox to your Archive folder, and Bin moves it
to your Trash folder; Not spam moves an email from your Junk folder to your inbox (undo moves
any of these back); and mail you read in reemail is marked read on the server. It never deletes anything, and it never creates folders: without an Archive or Trash
folder, the account says so and those moves wait until there is one.

## Layout

| Path | What |
| --- | --- |
| `server/` | The server: TypeScript on Node 26, SQLite (one file), Fastify. REST API at `/api` (OpenAPI at `/api/openapi.json`), MCP at `/mcp`, the web app at `/`. |
| `web/` | The web app (the "Ink" design). Plain HTML, CSS and JS served by the server. |
| `desktop/` | Electron apps for macOS, Windows and Linux. See [`desktop/README.md`](desktop/README.md). |
| `tools/import-mailspring.mjs` | Imports accounts and their passwords from Mailspring on macOS. |
| `deploy/` | Deploys the server to a Linux box over SSH, reached over its tailnet. |
| `mockups/` | The design mockups reemail started from. See [`mockups/README.md`](mockups/README.md). |

## Run the server locally

```
npm install
printf 'REEMAIL_DATA_DIR=%s\nREEMAIL_SECRET_KEY=%s\nREEMAIL_HOST=127.0.0.1\nREEMAIL_PORT=8787\nREEMAIL_PUBLIC_URL=http://127.0.0.1:8787\n' \
  "$PWD/.dev/data" "$(openssl rand -base64 32)" > .dev/env      # once; .dev/ is gitignored
npm run dev
```

On first start the server logs a one-time link (`?claim=...`) that creates the owner account.
Every setting is required; the server refuses to start without one. Keep `REEMAIL_SECRET_KEY`
safe: it decrypts the stored mail passwords.

`npm test` and `npm run typecheck` run the server's tests. Tests never send mail to a real
address; they use a local test SMTP server.

To try the web app on invented mail, see `server/scripts/seed-demo.ts`.

## Deploy

```
deploy/deploy.sh
```

It refuses to run unless everything is committed and already on `master` on GitHub.

Where it deploys to comes from the site config, `~/.config/reemail/site.env`. It lives outside the
repo and is never committed; copy `deploy/site.env.example` there and fill it in.

It builds the bundle, installs Node and the app under `/opt/reemail`, keeps data in
`/var/lib/reemail`, creates `/etc/reemail/env` with a secret key generated on the box (once),
and runs it as the `reemail` systemd service on 127.0.0.1:8787. Running it again updates the
app and keeps the data.

Every night (at `REEMAIL_BACKUP_CALENDAR`) `reemail-backup.timer` writes a checked copy of the database
to `/var/lib/reemail/backup/nightly.sqlite`, and each deploy writes `before-deploy.sqlite` just
before the new version's migrations run. The box's own backup (`REEMAIL_BACKUP_SCRIPT`) must
carry `/var/lib/reemail/backup` and `/etc/reemail/env` (the key to the stored passwords) off the
box; that script is the box's, set up by hand, and the deploy checks it includes both. A failed
copy starts the box's own failure notice (`REEMAIL_FAILURE_UNIT`).

It is reached over Tailscale only, by the machines on the box's tailnet. That is set up once by
hand on the box: `tailscale serve --bg --https=443 http://127.0.0.1:8787`, or another port in
place of 443, which then goes in `REEMAIL_PUBLIC_URL` too (`https://<box>.example.ts.net:<port>`).
The deploy checks it, so run it from a machine on the tailnet. `REEMAIL_PUBLIC_URL` is also written
to the server's own config: the server only accepts sign-ins from that address.

## Set up accounts

- **From Mailspring** (macOS): in Terminal.app run
  `node tools/import-mailspring.mjs --server <your reemail address>`, sign in to reemail when
  it asks, and allow the Keychain prompt.
- **By hand**: in reemail open the account sidebar (`a`), Manage accounts (`m`), then add an
  account (`h`).

Setting reemail up through an AI agent (a one-time token, the agent guide and MCP) is built but
switched off for now; see `agentTokenRoutes` in `server/src/auth/routes.ts`.
