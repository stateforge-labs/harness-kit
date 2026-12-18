#!/bin/sh
# harness-hooks bootstrap. Keep this snippet in your dotfiles. It trusts nothing from the server except bytes that
# match a signed manifest: it verifies manifest.json against your pinned allowed_signers, checks install.sh against the
# manifest's sha256, and only then runs it. The signature is for integrity only; the gateway still authenticates you.
#
#   sh install-bootstrap.sh https://<gateway>/hooks <identity> [install.sh options, e.g. --apply]
#
# Needs curl, ssh-keygen, node or bun, and one of sha256sum, shasum or openssl. ALLOWED (default
# ~/.config/harness-hooks/allowed_signers) and HELPER (default mcp-gateway-headers) may be set in the environment.
# The gateway URL must be https; http is accepted only for 127.0.0.1 and localhost. The header helper's JWT is held in a
# private temporary directory only while the three files are fetched, and the directory is removed when the script ends.
set -eu
umask 077
GW=${1:?gateway hooks URL}; ID=${2:?identity}; shift 2
GW=${GW%/}
ALLOWED=${ALLOWED:-$HOME/.config/harness-hooks/allowed_signers}; HELPER=${HELPER:-mcp-gateway-headers}
case $GW in
  *[!A-Za-z0-9._~:/%+-]*) echo "install-bootstrap: the gateway URL has a character outside [A-Za-z0-9._~:/%+-]" >&2; exit 1 ;;
esac
case $GW in
  https://*) PROTO=https ;;
  http://127.0.0.1 | http://127.0.0.1[:/]* | http://localhost | http://localhost[:/]*) PROTO=http ;;
  *) echo "install-bootstrap: the gateway URL must be https (http only for 127.0.0.1 and localhost)" >&2; exit 1 ;;
esac
RT=$(command -v node || command -v bun) || { echo "install-bootstrap: node or bun is needed" >&2; exit 1; }
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT; trap 'exit 130' INT; trap 'exit 143' TERM HUP

cat >"$T/j.mjs" <<'EOF'
import { readFileSync, writeFileSync } from "node:fs";
const [cmd, ...a] = process.argv.slice(2);
const fail = (m) => { process.stderr.write(`install-bootstrap: ${m}\n`); process.exit(1); };
if (cmd === "headers") {
  // The helper's JSON object on stdin becomes a curl header file (a[0]). Values are never printed.
  let h;
  try { h = JSON.parse(readFileSync(0, "utf8")); } catch { fail("the header helper did not print a JSON object"); }
  if (!h || typeof h !== "object" || Array.isArray(h)) fail("the header helper did not print a JSON object");
  const drop = new Set(["host", "content-length", "transfer-encoding", "connection"]);
  const lines = [];
  for (const [k, v] of Object.entries(h)) {
    if (drop.has(k.toLowerCase())) continue;
    if (!/^[A-Za-z0-9-]+$/.test(k) || typeof v !== "string" || !/^[\x20-\x7e]*$/.test(v)) fail(`the header helper printed an invalid header: ${k}`);
    lines.push(`${k}: ${v}`);
  }
  if (lines.length === 0) fail("the header helper printed no headers");
  writeFileSync(a[0], `${lines.join("\n")}\n`, { mode: 0o600 });
} else if (cmd === "sha") {
  // The sha256 that the (signature-checked) manifest a[0] lists for the path a[1].
  let m;
  try { m = JSON.parse(readFileSync(a[0], "utf8")); } catch { fail("manifest.json is not JSON"); }
  const f = Array.isArray(m && m.files) ? m.files.find((x) => x && x.path === a[1]) : undefined;
  if (!f || typeof f.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(f.sha256)) fail(`the manifest does not list ${a[1]}`);
  process.stdout.write(`${f.sha256}\n`);
} else fail("unknown command");
EOF

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d ' ' -f 1
  else openssl dgst -sha256 "$1" | sed 's/^.*= //'; fi
}
get() {
  if [ "$PROTO" = http ]; then
    curl -fsS --max-redirs 0 --proto =http --noproxy '*' --connect-timeout 10 --max-time 120 -H "@$T/h" -o "$T/$1" "$GW/install/$1"
  else
    curl -fsS --max-redirs 0 --proto =https --connect-timeout 10 --max-time 120 -H "@$T/h" -o "$T/$1" "$GW/install/$1"
  fi
}

"$HELPER" "$ID" | "$RT" "$T/j.mjs" headers "$T/h"
for f in manifest.json manifest.json.sig install.sh; do get "$f"; done
rm -f "$T/h"
ssh-keygen -Y verify -f "$ALLOWED" -I harness-hooks-release -n harness-hooks-install -s "$T/manifest.json.sig" <"$T/manifest.json" >/dev/null
want=$("$RT" "$T/j.mjs" sha "$T/manifest.json" install.sh)
[ "$(sha256_of "$T/install.sh")" = "$want" ] || { echo "install-bootstrap: install.sh does not match the signed manifest" >&2; exit 1; }
sh "$T/install.sh" --url "$GW" --identity "$ID" --helper "$HELPER" --allowed-signers "$ALLOWED" "$@"
