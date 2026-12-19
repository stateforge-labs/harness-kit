#!/bin/sh
# A stand-in for libsecret's secret-tool for the login tests: one file per issuer under $FAKE_KEYRING_DIR.
# FAKE_KEYRING_LOOKUP_SLEEP=<seconds> makes lookup slow (a keyring that has to unlock). FAKE_KEYRING_BROKEN=lookup makes lookup fail (a keyring whose round trip does not work); =all makes every command fail.
set -eu
dir="${FAKE_KEYRING_DIR:?FAKE_KEYRING_DIR is not set}"
command="$1"
shift
issuer=""
for arg in "$@"; do issuer="$arg"; done
key=$(printf '%s' "$issuer" | tr -c 'A-Za-z0-9' '_')
# A broken keyring says why on stderr, as secret-tool does when it cannot reach the Secret Service (a missing item is silent).
case "${FAKE_KEYRING_BROKEN:-}" in
all) echo "secret-tool: cannot reach the Secret Service" >&2; exit 1 ;;
lookup) if [ "$command" = lookup ]; then echo "secret-tool: cannot reach the Secret Service" >&2; exit 1; fi ;;
esac
if [ "$command" = lookup ] && [ -n "${FAKE_KEYRING_LOOKUP_SLEEP:-}" ]; then sleep "$FAKE_KEYRING_LOOKUP_SLEEP"; fi
case "$command" in
store) cat >"$dir/$key" ;;
lookup) [ -f "$dir/$key" ] && cat "$dir/$key" ;;
clear) rm -f "$dir/$key" ;;
*) exit 2 ;;
esac
