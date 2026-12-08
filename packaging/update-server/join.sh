#!/usr/bin/env bash
# Joins the parts of each build CI uploads to the update server, so every file is whole and can be fetched by byte
# range (the app's updater downloads only the ranges of a new build that changed). CI uploads in parts because
# Cloudflare, in front of the server, takes no upload over 100 MB.
#
# CI uploads a build's files as <root>/<version>/<file>.000, .001, ..., then a request <root>/join/<version>
# (sha512sum lines, one per file). For each request this cats the parts into <file>, checks it against the SHA-512,
# and removes the parts and the request. A build that fails gets <version>/JOIN.failed, which CI looks for. Then the
# files of all but the two newest joined versions go, keeping their .blockmap: an app on an old version downloads its
# blockmap to work out what changed.
#
# Run as the web server's user by reemail-update-join.service whenever a request appears in <root>/join/ (installed
# by install.sh). Every request is removed, done or failed, so the path unit does not start it again for nothing.
set -euo pipefail
shopt -s nullglob

root=$1
versions_kept=2

for request in "$root"/join/*; do
    version=$(basename "$request")
    if [[ ! $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || [ ! -d "$root/$version" ]; then
        echo "join/$version is not a request for a version folder: removed" >&2
        rm "$request"
        continue
    fi
    dir=$root/$version
    echo "joining $version"
    failed=""
    while read -r sha name; do
        if [[ ! $sha =~ ^[0-9a-f]{128}$ ]] || [[ ! $name =~ ^[A-Za-z0-9._-]+$ ]]; then
            failed="the request has a line it should not: $sha $name"
            break
        fi
        parts=("$dir/$name".[0-9][0-9][0-9])
        if [ ${#parts[@]} -eq 0 ]; then
            failed="no parts of $name"
            break
        fi
        cat "${parts[@]}" > "$dir/.$name.joining"
        if [ "$(sha512sum < "$dir/.$name.joining" | cut -d' ' -f1)" != "$sha" ]; then
            rm "$dir/.$name.joining"
            failed="the ${#parts[@]} parts of $name do not make the file the request lists"
            break
        fi
        mv "$dir/.$name.joining" "$dir/$name"
        rm "${parts[@]}"
        echo "  $name ($(stat -c %s "$dir/$name") bytes, from ${#parts[@]} parts)"
    done < "$request"
    if [ -n "$failed" ]; then
        echo "$version: $failed" >&2
        mv "$request" "$dir/JOIN.failed"
        continue
    fi
    # A rerun of a build that failed before.
    rm -f "$request" "$dir/JOIN.failed"
done

# Joined version folders, newest first. A build that failed (never published) is left alone.
finished=()
for dir in "$root"/*/; do
    version=$(basename "$dir")
    if [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && [ ! -e "$root/join/$version" ] && [ ! -e "$dir/JOIN.failed" ]; then
        finished+=("$version")
    fi
done
mapfile -t finished < <(printf '%s\n' "${finished[@]}" | sort -rV)
for version in "${finished[@]:$versions_kept}"; do
    for file in "$root/$version"/*; do
        [[ $file == *.blockmap ]] && continue
        rm "$file"
        echo "removed $version/$(basename "$file")"
    done
done
