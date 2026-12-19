#!/bin/sh
# Rebuild the benchmark setup of R-2026-12-18-03 from a harness-kit checkout (run from the repo root).
#   sh docs/research/studies/2026-12-18-hook-client-latency/scripts/setup.sh <work-dir>
# Starts a local hooks-server (auth off, loopback :18787) and the fake agent (unix socket + loopback :18788), builds today's
# install bundle, compiles the candidates, writes the client.env dirs and candidates.json. Then:
#   bun $here/bench.ts <work-dir>/candidates.json 50 warm out.tsv ; ... 20 cold out.tsv
set -eu
B=$1
here=$(cd "$(dirname "$0")" && pwd)
BUN=$(bun -e 'console.log(process.execPath)')
mkdir -p "$B/bin" "$B/home" "$B/data" "$B/run/harness-hooks"
chmod 700 "$B/run" "$B/run/harness-hooks"

BUN_OPTIONS=--conditions=stateforge-source bun packages/hooks-server/scripts/build-install.ts --out "$B/bundle"
cp packages/hooks/fixtures/claude/PreToolUse/04-bash.json "$B/payload.json"
echo 'console.log(1)' >"$B/empty.mjs"

D='--define __HARNESS_HOOKS_VERSION__="0.0.0-bench"'
C="--compile --format esm --conditions stateforge-source --no-compile-autoload-dotenv --no-compile-autoload-bunfig"
SHIM=packages/hooks/clients/shim/hook-shim.ts
# shellcheck disable=SC2086
bun build $SHIM $C $D --outfile "$B/bin/shim-plain"
# shellcheck disable=SC2086
bun build $SHIM $C $D --bytecode --outfile "$B/bin/shim-bc"
# shellcheck disable=SC2086
bun build $SHIM $C $D --bytecode --minify --outfile "$B/bin/shim-bcmin"
# shellcheck disable=SC2086
bun build "$here/proto-forward-client.ts" $C --bytecode --minify --outfile "$B/bin/proto-forward"
# shellcheck disable=SC2086
bun build "$here/proto-forward-native.ts" $C --bytecode --minify --outfile "$B/bin/proto-native"
for t in linux-arm64 darwin-arm64 darwin-x64; do
  # shellcheck disable=SC2086
  bun build $SHIM $C $D --bytecode --minify --target "bun-$t" --outfile "$B/bin/x-shim-bcmin-$t"
done
for f in "$here"/io/*.ts; do
  # shellcheck disable=SC2086
  bun build "$f" $C --bytecode --minify --outfile "$B/bin/io-$(basename "$f" .ts)"
done

for d in conf-true conf-noagent conf-agent; do mkdir -p "$B/$d/harness-hooks"; chmod 700 "$B/$d" "$B/$d/harness-hooks"; done
printf 'HOOK_RUNTIME=/bin/true\n' >"$B/conf-true/harness-hooks/client.env"
printf 'HOOK_RUNTIME=%s\nHOOK_URL=http://127.0.0.1:18787\n' "$BUN" >"$B/conf-noagent/harness-hooks/client.env"
printf 'HOOK_RUNTIME=%s\nHOOK_URL=http://127.0.0.1:18787\nHOOK_AUTH_ISSUER=https://issuer.invalid/application/o/x/\nHOOK_AUTH_CLIENT_ID=bench\n' "$BUN" >"$B/conf-agent/harness-hooks/client.env"
chmod 600 "$B"/conf-*/harness-hooks/client.env
python3 -I "$here/candidates.py" "$B" "$BUN"

(cd packages/hooks-server && PORT=18787 HOOK_LOG_FILE="$B/events.jsonl" BUN_OPTIONS=--conditions=stateforge-source setsid bun src/server.ts >"$B/server.log" 2>&1 &)
(setsid bun "$here/fake-agent.ts" "$B/run/harness-hooks/agent.sock" http://127.0.0.1:18787 18788 >"$B/agent.log" 2>&1 &)
echo "setup ready in $B"
