#!/usr/bin/env bash
# Deploy reemail to a Linux box over SSH: build here, copy the bundle, run it under systemd on
# 127.0.0.1:8787, reached over the box's tailnet, with a nightly copy of its database for the box's backup.
#
#   deploy/deploy.sh
#
# Which box, which address and which backup come from the site config, ~/.config/reemail/site.env: it lives
# outside the repo and is never committed (deploy/site.env.example lists its settings). Needs passwordless sudo on the box. Safe to run again: it keeps the data and the secret key
# (/etc/reemail/env is created once, on the box, and never sent anywhere).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# Only what is committed and on GitHub's master goes live. A deploy from anything else leaves the running version
# in one folder only, and the next deploy of master takes it away without a word.
CHANGES="$(git -C "$ROOT" status --porcelain --untracked-files=all)"
[ -z "$CHANGES" ] || { printf 'not deployed: these changes are not committed\n%s\n' "$CHANGES" >&2; exit 1; }
git -C "$ROOT" fetch --quiet origin master
git -C "$ROOT" merge-base --is-ancestor HEAD FETCH_HEAD \
  || { echo "not deployed: $(git -C "$ROOT" log -1 --format='%h (%s)') is not on GitHub's master yet; push it first" >&2; exit 1; }

SITE_ENV="$HOME/.config/reemail/site.env"
[ -f "$SITE_ENV" ] || { echo "$SITE_ENV is missing: copy deploy/site.env.example there and fill it in" >&2; exit 1; }
# shellcheck disable=SC1090
. "$SITE_ENV"
HOST="$REEMAIL_DEPLOY_HOST"
PUBLIC_URL="$REEMAIL_PUBLIC_URL"
BACKUP_SCRIPT="$REEMAIL_BACKUP_SCRIPT"
FAILURE_UNIT="$REEMAIL_FAILURE_UNIT"
BACKUP_CALENDAR="$REEMAIL_BACKUP_CALENDAR"
NODE_VERSION="v26.14.0"
PORT="8787"
PUBLIC_HOST="${PUBLIC_URL#https://}"
case "$PUBLIC_HOST" in *:*) ;; *) PUBLIC_HOST="$PUBLIC_HOST:443" ;; esac   # tailscale names every address with its port

echo "[1/6] building the server bundle"
(cd "$ROOT/server" && npm run build --silent)
test -f "$ROOT/web/index.html" || { echo "web/index.html is missing: build the web app first" >&2; exit 1; }

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/app/server/dist" "$STAGE/app/tools"
cp "$ROOT/server/dist/server.mjs" "$STAGE/app/server/dist/"
cp "$ROOT/server/package.json" "$STAGE/app/server/"   # the server reports its version from it
rsync -a --exclude '.DS_Store' "$ROOT/web/" "$STAGE/app/web/"
cp "$ROOT/tools/import-mailspring.mjs" "$STAGE/app/tools/"
cp "$ROOT/deploy/backup.mjs" "$STAGE/app/"
sed "s|@FAILURE_UNIT@|$FAILURE_UNIT|" "$ROOT/deploy/reemail-backup.service.in" > "$STAGE/reemail-backup.service"
sed "s|@BACKUP_CALENDAR@|$BACKUP_CALENDAR|" "$ROOT/deploy/reemail-backup.timer.in" > "$STAGE/reemail-backup.timer"
if grep -q '@[A-Z_]*@' "$STAGE/reemail-backup.service" "$STAGE/reemail-backup.timer"; then echo "a backup unit has an unfilled @...@" >&2; exit 1; fi

echo "[2/6] copying to $HOST"
rsync -a --delete "$STAGE/app/" "$HOST:/tmp/reemail-app/"
scp -q "$ROOT/deploy/reemail.service" "$STAGE/reemail-backup.service" "$STAGE/reemail-backup.timer" "$HOST:/tmp/"

echo "[3/6] installing on $HOST"
ssh "$HOST" "sudo NODE_VERSION='$NODE_VERSION' PORT='$PORT' PUBLIC_URL='$PUBLIC_URL' bash -s" <<'REMOTE'
set -euo pipefail

if ! id reemail >/dev/null 2>&1; then
  echo "  creating the reemail system user"
  useradd --system --home-dir /var/lib/reemail --create-home --shell /usr/sbin/nologin reemail
fi
install -d -o reemail -g reemail -m 700 /var/lib/reemail

if [ "$(/opt/reemail/node/bin/node --version 2>/dev/null || true)" != "$NODE_VERSION" ]; then
  echo "  installing Node $NODE_VERSION"
  tmp="$(mktemp -d)"
  base="https://nodejs.org/dist/$NODE_VERSION"
  file="node-$NODE_VERSION-linux-x64.tar.xz"
  curl -fsSL "$base/$file" -o "$tmp/$file"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c -)
  rm -rf /opt/reemail/node.new && mkdir -p /opt/reemail/node.new
  tar -xJf "$tmp/$file" -C /opt/reemail/node.new --strip-components=1
  rm -rf /opt/reemail/node && mv /opt/reemail/node.new /opt/reemail/node
  rm -rf "$tmp"
fi

rm -rf /opt/reemail/app.new && cp -R /tmp/reemail-app /opt/reemail/app.new
chown -R root:root /opt/reemail/app.new && chmod -R go-w /opt/reemail/app.new
rm -rf /opt/reemail/app.old && { [ -d /opt/reemail/app ] && mv /opt/reemail/app /opt/reemail/app.old || true; }
mv /opt/reemail/app.new /opt/reemail/app

if [ ! -f /etc/reemail/env ]; then
  echo "  creating /etc/reemail/env with a new secret key (it never leaves this box)"
  install -d -m 750 -o root -g reemail /etc/reemail
  umask 027
  printf 'REEMAIL_DATA_DIR=/var/lib/reemail\nREEMAIL_SECRET_KEY=%s\nREEMAIL_HOST=127.0.0.1\nREEMAIL_PORT=%s\nREEMAIL_PUBLIC_URL=%s\n' \
    "$(openssl rand -base64 32)" "$PORT" "$PUBLIC_URL" > /etc/reemail/env
  chown root:reemail /etc/reemail/env && chmod 640 /etc/reemail/env
fi
grep -qx "REEMAIL_PUBLIC_URL=$PUBLIC_URL" /etc/reemail/env || { echo "/etc/reemail/env has a different REEMAIL_PUBLIC_URL; fix it by hand" >&2; exit 1; }

# A copy of the database as it is before the new version's migrations run (kept until the next deploy).
if [ -f /var/lib/reemail/reemail.sqlite ]; then
  runuser -u reemail -- env REEMAIL_DATA_DIR=/var/lib/reemail /opt/reemail/node/bin/node /opt/reemail/app/backup.mjs before-deploy
fi

install -m 644 /tmp/reemail.service /tmp/reemail-backup.service /tmp/reemail-backup.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --quiet reemail
systemctl enable --quiet --now reemail-backup.timer
systemctl restart reemail
REMOTE

echo "[4/6] waiting for reemail to answer on $HOST"
ssh "$HOST" 'for i in $(seq 1 30); do curl -fsS -o /dev/null http://127.0.0.1:'"$PORT"'/api/openapi.json && { echo "  up"; exit 0; }; sleep 1; done; echo "  reemail did not start; last log lines:" >&2; sudo journalctl -u reemail -n 40 --no-pager >&2; exit 1'

echo "[5/6] checking tailscale serve sends $PUBLIC_URL to reemail"
# It is set up once by hand on the box: tailscale serve --bg --https=<the port in $PUBLIC_URL> http://127.0.0.1:$PORT. See README.
ssh "$HOST" "tailscale serve status --json" | node -e '
  const [host, proxy] = process.argv.slice(1);
  const web = JSON.parse(require("node:fs").readFileSync(0, "utf8")).Web ?? {};   // absent when nothing is served
  const found = web[host]?.Handlers["/"]?.Proxy;
  if (found !== proxy) { console.error(`tailscale serve sends ${host} to ${found ?? "nothing"}, not ${proxy} (see README)`); process.exit(1); }
' "$PUBLIC_HOST" "http://127.0.0.1:$PORT"
curl -fsS -o /dev/null "$PUBLIC_URL/api/openapi.json" || { echo "$PUBLIC_URL does not answer (is this machine on the tailnet?)" >&2; exit 1; }
echo "  live at $PUBLIC_URL"

echo "[6/6] checking the box's backup carries reemail's database copies and key off the box"
# The box's own backup ($BACKUP_SCRIPT, set up by hand) must include /var/lib/reemail/backup (the nightly and
# before-deploy copies) and /etc/reemail/env (the key to the stored passwords).
ssh "$HOST" "sudo grep -q '/var/lib/reemail/backup' '$BACKUP_SCRIPT' && sudo grep -q '/etc/reemail/env' '$BACKUP_SCRIPT'" \
  || { echo "the box's backup ($BACKUP_SCRIPT) does not include /var/lib/reemail/backup and /etc/reemail/env (see README)" >&2; exit 1; }
ssh "$HOST" "sudo test -f /var/lib/reemail/backup/nightly.sqlite" || ssh "$HOST" "sudo systemctl start reemail-backup.service"
echo "  backed up nightly"

if ssh "$HOST" "sudo journalctl -u reemail -n 200 --no-pager" | grep -q 'claim='; then
  echo
  echo "No owner yet. The one-time owner link is in the server log on $HOST:"
  echo "  ssh $HOST 'sudo journalctl -u reemail -n 200 --no-pager | grep claim= | tail -1'"
fi
