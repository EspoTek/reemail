#!/usr/bin/env bash
# Box half of the reemail update-server setup. Runs ON the update host as root, staged and driven by
# tools/setup_update_server.sh:
#
#     sudo bash ~/reemail-update-server/install.sh <domain> <owner>
#
# <domain> is the update server's public name; <owner> is the account on this host whose ~/.config holds the keys.
#
# Idempotent: the keys are made once and reused on every later run, so re-running re-renders the snippet and
# reloads nginx without cutting off builds already out there (the read key is baked into them). It also installs
# join.sh and its systemd units, which join the parts CI uploads into whole files (see join.sh).
set -euo pipefail

[ $# -eq 2 ] || { echo "usage: $0 <domain> <owner>" >&2; exit 2; }
DOMAIN=$1
OWNER=$2
KEYS=/home/$OWNER/.config/reemail-updates/keys.env   # read back over ssh, no sudo
VHOST=/etc/nginx/sites-available/$DOMAIN
CONF=/etc/nginx/$DOMAIN.d/reemail.conf
ROOT=/var/www/updates/reemail
here=$(cd "$(dirname "$0")" && pwd)

[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
# The vhost for $DOMAIN is not reemail's; it must include the folder this goes in.
grep -q "include /etc/nginx/$DOMAIN.d/\*.conf;" "$VHOST" || {
    echo "$VHOST does not include /etc/nginx/$DOMAIN.d/*.conf: add that include to the vhost first" >&2
    exit 1
}

echo "[1/5] keys"
if [ -s "$KEYS" ]; then
    echo "  reusing $KEYS"
else
    install -d -m 700 -o "$OWNER" -g "$OWNER" "$(dirname "$KEYS")"
    ( umask 077
      printf 'UPDATE_READ_KEY=%s\nUPDATE_UPLOAD_KEY=%s\n' \
          "$(openssl rand -hex 24)" "$(openssl rand -hex 24)" > "$KEYS" )
    chown "$OWNER:$OWNER" "$KEYS"
    echo "  generated $KEYS"
fi
# shellcheck disable=SC1090
. "$KEYS"

echo "[2/5] nginx snippet"
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
sed -e "s/@READ_KEY@/$UPDATE_READ_KEY/g" -e "s/@UPLOAD_KEY@/$UPDATE_UPLOAD_KEY/g" \
    "$here/reemail.conf.in" > "$tmp"
install -d -m 755 "$(dirname "$CONF")"
install -m 640 -o root -g root "$tmp" "$CONF"

echo "[3/5] web root"
install -d -o www-data -g www-data "$ROOT" "$ROOT/join"

echo "[4/5] joining uploaded parts"
install -D -m 755 -o root -g root "$here/join.sh" /usr/local/lib/reemail-updates/join.sh
install -m 644 -o root -g root "$here/reemail-update-join.service" "$here/reemail-update-join.path" /etc/systemd/system/
systemctl daemon-reload
systemctl enable reemail-update-join.path
# Restarted, not just started, so a re-run takes up a changed unit.
systemctl restart reemail-update-join.path
systemctl is-active --quiet reemail-update-join.path || { echo "reemail-update-join.path is not active" >&2; exit 1; }

echo "[5/5] reload"
# A snippet that fails here must not stay: nginx keeps serving the old config, but its next restart would take
# every app on the box down with it.
if ! nginx -t; then
    rm -f "$CONF"
    echo "nginx rejected the snippet; removed it again" >&2
    nginx -t
    exit 1
fi
systemctl reload nginx

# Straight at nginx, bypassing the tunnel, so a failure here is ours.
code() {
    curl -ks -o /dev/null -w '%{http_code}' --resolve "$DOMAIN:443:127.0.0.1" \
        "$@" "https://$DOMAIN/reemail/latest-mac.yml"
}
# `systemctl reload` returns before the new workers take over.
for i in 1 2 3 4 5 6 7 8 9 10; do
    no_key=$(code)
    [ "$no_key" = 401 ] && break
    sleep 1
done
with_key=$(code -H "X-Api-Key: $UPDATE_READ_KEY")
echo "local check: without key $no_key (want 401), with read key $with_key (want 200, or 404 before the first publish)"
if [ "$no_key" != 401 ] || { [ "$with_key" != 200 ] && [ "$with_key" != 404 ]; }; then
    echo "key enforcement check FAILED" >&2
    exit 1
fi
echo "done"
