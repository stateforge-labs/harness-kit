#!/bin/sh
# harness-hooks bootstrap. Keep this snippet in your dotfiles. It trusts nothing from the server except bytes that
# match a signed manifest: it verifies manifest.json against your pinned allowed_signers, checks install.sh against the
# manifest's sha256, and only then runs it. The signature is for integrity only; the gateway still authenticates you.
#
#   sh install-bootstrap.sh https://<gateway>/hooks <identity> [install.sh options, e.g. --apply]
#
# Needs curl, ssh-keygen and sha256sum (macOS: shasum -a 256). ALLOWED and HELPER may be set in the environment.
set -eu
GW=${1:?gateway hooks URL}; ID=${2:?identity}; shift 2
ALLOWED=${ALLOWED:-$HOME/.config/harness-hooks/allowed_signers}; HELPER=${HELPER:-mcp-gateway-headers}
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT; umask 077
"$HELPER" "$ID" | sed 's/^{//; s/}$//; s/","/"\n"/g' | sed 's/^"\([^"]*\)":"\(.*\)"$/\1: \2/' >"$T/h"
for f in manifest.json manifest.json.sig install.sh; do curl -fsS --max-redirs 0 -H "@$T/h" -o "$T/$f" "$GW/install/$f"; done
ssh-keygen -Y verify -f "$ALLOWED" -I harness-hooks-release -n harness-hooks-install -s "$T/manifest.json.sig" <"$T/manifest.json" >/dev/null
want=$(tr -d ' \n' <"$T/manifest.json" | sed -n 's/.*"path":"install\.sh","sha256":"\([0-9a-f]\{64\}\)".*/\1/p')
[ -n "$want" ] && [ "$(sha256sum "$T/install.sh" | cut -d ' ' -f 1)" = "$want" ] || { echo "install.sh does not match the signed manifest" >&2; exit 1; }
exec sh "$T/install.sh" --url "$GW" --identity "$ID" --helper "$HELPER" --allowed-signers "$ALLOWED" "$@"
