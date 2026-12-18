#!/bin/sh
# Sign an install bundle: sh sign-install.sh <bundle-dir> <private-key-file>
# Writes <bundle-dir>/manifest.json.sig (ssh-keygen -Y sign, namespace harness-hooks-install) and checks it again with the
# key's own public half. The key is copied to a private temp file first, because ssh-keygen refuses a key that others can read.
set -eu

[ "$#" -eq 2 ] || { echo "usage: sign-install.sh <bundle-dir> <private-key-file>" >&2; exit 2; }
dir=$1
key=$2
[ -f "$dir/manifest.json" ] || { echo "sign-install: $dir/manifest.json not found" >&2; exit 1; }
[ -f "$key" ] || { echo "sign-install: key file not found" >&2; exit 1; }

umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT HUP INT TERM
cp "$key" "$work/key"
chmod 600 "$work/key"

rm -f "$dir/manifest.json.sig"
ssh-keygen -Y sign -q -n harness-hooks-install -f "$work/key" "$dir/manifest.json"

printf 'harness-hooks-release %s\n' "$(ssh-keygen -y -f "$work/key")" >"$work/allowed_signers"
ssh-keygen -Y verify -f "$work/allowed_signers" -I harness-hooks-release -n harness-hooks-install \
  -s "$dir/manifest.json.sig" <"$dir/manifest.json" >/dev/null
echo "sign-install: signed $dir/manifest.json"
