#!/bin/bash
# usage: codex-wrap.sh <variant> <Event>; wraps the hook command, records wall ns around it (boundary: wrapper, includes bash+date ~1-2ms)
V=$1; E=$2; B=/home/coder/.cache/claude-tmp/claude-1000/-home-coder-Projects-homelab-harness-kit-worktrees-g11-review/f23c392b-f265-4191-bb84-5c2a852df8b7/scratchpad/bench
t0=$(date +%s%N)
if [ "$V" = today ]; then
  XDG_CONFIG_HOME=$B/conf-agent XDG_RUNTIME_DIR=$B/run XDG_DATA_HOME=$B/data sh $B/bundle/shim/run-shim.sh codex $E
else
  PROTO_SOCKET=$B/run/harness-hooks/agent.sock $B/bin/proto-native codex
fi
t1=$(date +%s%N)
printf '%s\t%s\t%s\n' "$V" "$E" $(( (t1-t0)/1000 )) >> /home/coder/Projects/homelab/harness-kit.worktrees/g12-int/docs/research/studies/2026-12-18-hook-client-latency/evidence/codex-wrap-us.tsv
