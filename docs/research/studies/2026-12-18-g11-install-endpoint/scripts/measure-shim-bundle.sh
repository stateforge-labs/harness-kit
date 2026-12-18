#!/usr/bin/env bash
# Bundles the command shim and the OpenCode plugin from a harness-kit checkout, without changing it, and times the shim
# against a closed port (fail-open path). Usage: scripts/measure-shim-bundle.sh <harness-kit checkout> <out dir>
set -euo pipefail
repo="${1:?checkout}"; out="${2:?out dir}"; mkdir -p "$out"
bun --version; node --version; uname -sm
bun build "$repo/packages/hooks/clients/shim/hook-shim.ts" --target=node --format=esm --minify --outfile "$out/hook-shim.mjs"
bun build "$repo/packages/hooks/clients/opencode/plugin.ts" --target=bun --format=esm --outfile "$out/opencode-plugin.js"
bun build "$repo/packages/hooks/clients/shim/hook-shim.ts" --compile --minify --outfile "$out/hook-shim-bin"
ls -l "$out"; sha256sum "$out"/*
payload='{"hook_event_name":"PreToolUse","session_id":"x","tool_name":"Bash","tool_input":{"command":"ls"}}'
for runner in "node $out/hook-shim.mjs" "bun $out/hook-shim.mjs" "$out/hook-shim-bin"; do
  for _ in 1 2 3; do
    s=$(date +%s%N)
    answer=$(printf '%s' "$payload" | HOOK_URL=http://127.0.0.1:9 HOOK_SHIM_TIMEOUT_MS=2000 $runner --harness claude)
    e=$(date +%s%N)
    echo "$runner answer=$answer ms=$(( (e - s) / 1000000 ))"
  done
done
