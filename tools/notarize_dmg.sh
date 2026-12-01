#!/usr/bin/env bash
# Signs, notarizes and staples the macOS disk images electron-builder made, then has Gatekeeper judge every image
# and every app in them and in the zips, as a person's Mac would. electron-builder has already signed, notarized
# and stapled the app itself (desktop/package.json: hardenedRuntime, entitlements; APPLE_* in the environment);
# this does the same for the .dmg around it, so it opens without a round trip to Apple, and checks nothing
# shipped unnotarized (electron-builder only warns when it cannot notarize).
#
#   tools/notarize_dmg.sh desktop/out
#
# Needs the Developer ID identity in a keychain on the search list, and APPLE_ID, APPLE_ID_PASSWORD (an
# app-specific password) and APPLE_TEAM_ID in the environment.
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: $0 <electron-builder output folder>" >&2; exit 2; }
out=$1
for v in APPLE_ID APPLE_ID_PASSWORD APPLE_TEAM_ID; do
    [ -n "${!v:-}" ] || { echo "$v is not set" >&2; exit 1; }
done
identity=$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -1)
[ -n "$identity" ] || { echo "no 'Developer ID Application' identity in the keychain" >&2; exit 1; }
shopt -s nullglob
dmgs=("$out"/*.dmg)
zips=("$out"/reemail-macos-*.zip)
[ ${#dmgs[@]} -gt 0 ] || { echo "no .dmg in $out" >&2; exit 1; }
[ ${#zips[@]} -gt 0 ] || { echo "no macOS .zip in $out" >&2; exit 1; }

work=$(mktemp -d)
trap 'for m in "$work"/mnt-*; do hdiutil detach -quiet "$m" 2>/dev/null || true; done; rm -rf "$work"' EXIT

# Submits one file and waits. notarytool exits 0 even when Apple rejects the submission, so the status line decides.
notarize() {
    local what=$1 log
    echo "notarizing $(basename "$what") (the slow part)"
    if ! log=$(xcrun notarytool submit "$what" --apple-id "$APPLE_ID" \
        --password "$APPLE_ID_PASSWORD" --team-id "$APPLE_TEAM_ID" --wait 2>&1); then
        echo "$log" >&2
        echo "notarytool could not submit $(basename "$what")" >&2
        exit 1
    fi
    echo "$log"
    grep -q '^ *status: Accepted$' <<<"$log" || {
        echo "notarization of $(basename "$what") was not accepted" >&2
        local id
        id=$(sed -n 's/^ *id: \(.*\)$/\1/p' <<<"$log" | head -1)
        [ -z "$id" ] || xcrun notarytool log "$id" --apple-id "$APPLE_ID" \
            --password "$APPLE_ID_PASSWORD" --team-id "$APPLE_TEAM_ID" >&2
        exit 1
    }
}

# Gatekeeper's verdict on one app, and its stapled ticket.
judge_app() {
    xcrun stapler validate "$1"
    spctl --assess --type execute --verbose=2 "$1"
}

n=0
for dmg in "${dmgs[@]}"; do
    echo "== $(basename "$dmg")"
    codesign --force --timestamp --sign "$identity" "$dmg"
    codesign --verify --verbose=2 "$dmg"
    notarize "$dmg"
    xcrun stapler staple "$dmg"
    xcrun stapler validate "$dmg"
    spctl --assess --type open --context context:primary-signature --verbose=2 "$dmg"
    n=$((n + 1))
    mnt=$work/mnt-$n
    hdiutil attach -quiet -nobrowse -readonly -mountpoint "$mnt" "$dmg"
    judge_app "$mnt/reemail.app"
    hdiutil detach -quiet "$mnt"
done
for zip in "${zips[@]}"; do
    echo "== $(basename "$zip")"
    n=$((n + 1))
    ditto -x -k "$zip" "$work/zip-$n"
    judge_app "$work/zip-$n/reemail.app"
done
echo "all macOS images and apps signed, notarized and stapled"
