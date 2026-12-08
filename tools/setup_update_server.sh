#!/usr/bin/env bash
# Sets up https://<UPDATE_SERVER_DOMAIN>/reemail/ for the desktop app's updater, from the Mac. The update host and
# the nginx vhost for that domain already exist and are not reemail's; this adds reemail's folder to them. Every
# step converges and re-verifies, so re-run it whenever. The host, domain and owner come from the site config,
# ~/.config/reemail/site.env, which lives outside the repo (deploy/site.env.example lists its settings).
#
#   1. signing key   ~/.config/reemail/update_signing_key.pem (made once).
#                    BACK THIS UP: builds already out there only accept its signatures.
#   2. box           stages packaging/update-server/ on the update host and runs install.sh there under sudo
#                    (SUDO_PASSWORD_FILE, a file holding the password, or a terminal to ask in).
#   3. verify        key enforcement end to end through the tunnel.
#   4. GitHub        secrets UPDATE_READ_KEY / UPDATE_UPLOAD_KEY / UPDATE_SIGNING_KEY, variable UPDATE_BASE_URL.
set -euo pipefail

SITE_ENV="$HOME/.config/reemail/site.env"
[ -f "$SITE_ENV" ] || { echo "$SITE_ENV is missing: copy deploy/site.env.example there and fill it in" >&2; exit 1; }
# shellcheck disable=SC1090
. "$SITE_ENV"
HOST="$UPDATE_SERVER_HOST"
DOMAIN="$UPDATE_SERVER_DOMAIN"
OWNER="$UPDATE_SERVER_OWNER"
REPO=EspoTek/reemail
SIGNING_KEY=$HOME/.config/reemail/update_signing_key.pem
REMOTE_DIR=reemail-update-server
REMOTE_KEYS=.config/reemail-updates/keys.env
here=$(cd "$(dirname "$0")/.." && pwd)

echo "[1/4] signing key"
if [ ! -s "$SIGNING_KEY" ]; then
    mkdir -p "$(dirname "$SIGNING_KEY")"
    ( umask 077; openssl genpkey -algorithm ed25519 -out "$SIGNING_KEY" )
    echo "  generated $SIGNING_KEY - back it up"
fi
public=$(openssl pkey -in "$SIGNING_KEY" -pubout -outform DER | tail -c 32 | xxd -p -c 64)
if ! grep -q "'$public'" "$here/desktop/src/updater.js"; then
    echo "PUBLIC_KEY_HEX in desktop/src/updater.js is not the public half of $SIGNING_KEY" >&2
    echo "($public). Builds out there verify against the committed one; restore the matching" >&2
    echo "private key rather than changing it." >&2
    exit 1
fi
echo "  public key $public matches desktop/src/updater.js"

echo "[2/4] box"
ssh "$HOST" "mkdir -p $REMOTE_DIR"
scp -q "$here/packaging/update-server/"{install.sh,reemail.conf.in,join.sh,reemail-update-join.service,reemail-update-join.path} \
    "$HOST:$REMOTE_DIR/"
if [ -n "${SUDO_PASSWORD_FILE:-}" ]; then
    ssh "$HOST" "sudo -S -p '' bash $REMOTE_DIR/install.sh '$DOMAIN' '$OWNER'" < "$SUDO_PASSWORD_FILE"
elif [ -t 0 ]; then
    ssh -t "$HOST" "sudo bash $REMOTE_DIR/install.sh '$DOMAIN' '$OWNER'"
else
    echo "No terminal for the sudo password and no SUDO_PASSWORD_FILE. Run this, then re-run me:" >&2
    echo "  ssh -t $HOST \"sudo bash $REMOTE_DIR/install.sh '$DOMAIN' '$OWNER'\"" >&2
    exit 1
fi
read_key=$(ssh "$HOST" "sed -n 's/^UPDATE_READ_KEY=//p' $REMOTE_KEYS")
upload_key=$(ssh "$HOST" "sed -n 's/^UPDATE_UPLOAD_KEY=//p' $REMOTE_KEYS")
if [ ${#read_key} -ne 48 ] || [ ${#upload_key} -ne 48 ]; then
    echo "could not read the keys back from $HOST:$REMOTE_KEYS" >&2
    exit 1
fi

echo "[3/4] verifying key enforcement through the tunnel"
code() { curl -s -o /dev/null -w '%{http_code}' "$@" "https://$DOMAIN/reemail/latest-mac.yml"; }
no_key=$(code)
with_key=$(code -H "X-Api-Key: $read_key")
upload_as_reader=$(curl -s -o /dev/null -w '%{http_code}' -X PUT --data-binary probe -H "X-Api-Key: $read_key" "https://$DOMAIN/reemail/probe.txt")
echo "  without key: $no_key (want 401)   read key: $with_key (want 200, or 404 before the first publish)   PUT with read key: $upload_as_reader (want 401)"
if [ "$no_key" != 401 ] || [ "$upload_as_reader" != 401 ] || { [ "$with_key" != 200 ] && [ "$with_key" != 404 ]; }; then
    echo "key enforcement check FAILED" >&2
    exit 1
fi

echo "[4/4] GitHub Actions secrets and variable on $REPO"
gh variable set UPDATE_BASE_URL --repo "$REPO" --body "https://$DOMAIN/reemail/"
gh secret set UPDATE_READ_KEY --repo "$REPO" --body "$read_key"
gh secret set UPDATE_UPLOAD_KEY --repo "$REPO" --body "$upload_key"
gh secret set UPDATE_SIGNING_KEY --repo "$REPO" < "$SIGNING_KEY"

echo "done. The next push to master publishes a build the app can update to."
