#!/usr/bin/env bash
# Gives CI what it needs to sign and notarize the macOS desktop build, from the Mac
# that holds the Developer ID. Re-run it whenever (new certificate, new
# app-specific password): every step converges and re-verifies.
#
#   1. identity   the "Developer ID Application" identity in the login
#                 keychain, exported to a one-off .p12 (Keychain asks once
#                 to let `security` use the private key - click Allow), or
#                 an existing export given as --p12 FILE (P12_PASSWORD or a
#                 prompt). Only that identity, plus Apple's intermediate
#                 CA, goes in: the file is cut down and re-wrapped.
#   2. notary     APPLE_ID and APPLE_ID_PASSWORD (an app-specific password
#                 from https://account.apple.com, NOT the account one) from
#                 the environment or a prompt, checked against notarytool
#                 before anything is stored.
#   3. GitHub     MACOS_CERTIFICATE (base64 .p12), MACOS_CERTIFICATE_PWD,
#                 APPLE_ID, APPLE_ID_PASSWORD, APPLE_TEAM_ID - the same five
#                 names Labrador's mac.yml uses, so the values are shared.
#
# --dry-run does everything except the `gh secret set` calls.
set -euo pipefail

REPO=EspoTek/reemail
KEYCHAIN=${KEYCHAIN:-$HOME/Library/Keychains/login.keychain-db}

p12_in=
dry_run=0
while [ $# -gt 0 ]; do
    case $1 in
        --p12) p12_in=$2; shift 2 ;;
        --dry-run) dry_run=1; shift ;;
        *) echo "usage: $0 [--p12 FILE] [--dry-run]" >&2; exit 2 ;;
    esac
done

ask() {   # ask VAR "prompt" [-s]: environment first, then the terminal.
    local var=$1 prompt=$2 silent=${3:-}
    [ -z "${!var:-}" ] || return 0
    [ -t 0 ] || { echo "$var is not set and there is no terminal to ask" >&2; exit 1; }
    read -r $silent -p "$prompt: " "$var" </dev/tty
    [ -z "$silent" ] || echo
    export "$var"
}

work=$(mktemp -d)
chmod 700 "$work"
trap 'rm -rf "$work"' EXIT

echo "[1/3] identity"
if [ -n "$p12_in" ]; then
    [ -s "$p12_in" ] || { echo "no file at $p12_in" >&2; exit 1; }
    ask P12_PASSWORD "password of $p12_in" -s
    in_pass=$P12_PASSWORD
    cp "$p12_in" "$work/in.p12"
else
    in_pass=$(openssl rand -base64 24)
    echo "  exporting from $KEYCHAIN (allow 'security' in the Keychain prompt)"
    security export -k "$KEYCHAIN" -t identities -f pkcs12 -P "$in_pass" -o "$work/in.p12"
fi

# Unpack to PEM. OpenSSL 3 needs -legacy for the RC2 encryption older
# exports use.
unpack() {
    openssl pkcs12 -in "$work/in.p12" -passin "pass:$in_pass" -nodes "$@" 2>/dev/null ||
        openssl pkcs12 -legacy -in "$work/in.p12" -passin "pass:$in_pass" -nodes "$@"
}
unpack -nokeys -clcerts -out "$work/certs.pem"
unpack -nocerts -out "$work/keys.pem"
# One bag per file, so the certificate and its key can be matched by
# localKeyID.
split_bags() { awk -v dir="$2" '/^Bag Attributes/{n++} {print > sprintf("%s/%02d.pem", dir, n)}' "$1"; }
mkdir -p "$work/certs" "$work/keys"
split_bags "$work/certs.pem" "$work/certs"
split_bags "$work/keys.pem" "$work/keys"
leaf=
for f in "$work"/certs/*.pem; do
    if grep -q 'subject=.*Developer ID Application' "$f"; then
        [ -z "$leaf" ] || { echo "more than one Developer ID Application certificate in the export" >&2; exit 1; }
        leaf=$f
    fi
done
[ -n "$leaf" ] || { echo "no 'Developer ID Application' certificate in the export" >&2; exit 1; }
key_id=$(sed -n 's/^ *localKeyID: *//p' "$leaf" | head -1)
[ -n "$key_id" ] || { echo "certificate bag has no localKeyID" >&2; exit 1; }
key=$(grep -l "^ *localKeyID: *$key_id\$" "$work"/keys/*.pem | head -1)
[ -n "$key" ] || { echo "no private key for localKeyID $key_id in the export" >&2; exit 1; }
identity=$(openssl x509 -in "$leaf" -noout -subject -nameopt sep_multiline | sed -n 's/^ *CN=//p')
team_id=$(sed -n 's/.*(\([A-Z0-9]\{10\}\))$/\1/p' <<<"$identity")
[ -n "$team_id" ] || { echo "no team id in '$identity'" >&2; exit 1; }
not_after=$(openssl x509 -in "$leaf" -noout -enddate | cut -d= -f2)
openssl x509 -in "$leaf" -noout -checkend $((30 * 86400)) >/dev/null ||
    { echo "'$identity' expires within 30 days ($not_after); renew it first" >&2; exit 1; }
echo "  $identity (team $team_id, valid until $not_after)"

# The intermediate goes in too: the ephemeral keychain CI signs from has
# no other way to complete the chain.
security find-certificate -c "Developer ID Certification Authority" -a -p > "$work/chain.pem"
grep -q BEGIN "$work/chain.pem" || { echo "no 'Developer ID Certification Authority' certificate in the keychains" >&2; exit 1; }

p12_pass=$(openssl rand -base64 24)
openssl pkcs12 -export -inkey "$key" -in "$leaf" -certfile "$work/chain.pem" \
    -name "$identity" -passout "pass:$p12_pass" -out "$work/out.p12"

# Import it exactly the way the workflow does, and check the identity is
# usable from that keychain before it goes anywhere.
kc=$work/test.keychain-db
kc_pass=$(openssl rand -base64 24)
security create-keychain -p "$kc_pass" "$kc"
security unlock-keychain -p "$kc_pass" "$kc"
security import "$work/out.p12" -P "$p12_pass" -A -t cert -f pkcs12 -k "$kc" >/dev/null
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$kc_pass" "$kc" >/dev/null
security find-identity -p codesigning "$kc" | grep -q "\"$identity\"" ||
    { echo "the re-wrapped .p12 does not import as a code-signing identity" >&2; exit 1; }
security delete-keychain "$kc"
echo "  .p12 imports cleanly ($(wc -c <"$work/out.p12" | tr -d ' ') bytes)"

echo "[2/3] notary credentials"
ask APPLE_ID "Apple ID (email)"
ask APPLE_ID_PASSWORD "app-specific password for $APPLE_ID" -s
if ! xcrun notarytool history --apple-id "$APPLE_ID" --password "$APPLE_ID_PASSWORD" \
        --team-id "$team_id" >"$work/history.txt" 2>&1; then
    cat "$work/history.txt" >&2
    echo "notarytool rejected the credentials (app-specific password? team $team_id?)" >&2
    exit 1
fi
echo "  accepted by notarytool for team $team_id"

echo "[3/3] GitHub Actions secrets on $REPO"
if [ $dry_run -eq 1 ]; then
    echo "  dry run: would set MACOS_CERTIFICATE MACOS_CERTIFICATE_PWD APPLE_ID APPLE_ID_PASSWORD APPLE_TEAM_ID=$team_id"
    exit 0
fi
gh secret set MACOS_CERTIFICATE --repo "$REPO" --body "$(base64 -i "$work/out.p12")"
gh secret set MACOS_CERTIFICATE_PWD --repo "$REPO" --body "$p12_pass"
gh secret set APPLE_ID --repo "$REPO" --body "$APPLE_ID"
gh secret set APPLE_ID_PASSWORD --repo "$REPO" --body "$APPLE_ID_PASSWORD"
gh secret set APPLE_TEAM_ID --repo "$REPO" --body "$team_id"
echo "done. The next push to master ships a signed, notarized .dmg."
