#!/bin/bash
# unix-socket and /install route, compiled vs bun run
SC=/home/coder/.cache/claude-tmp/claude-1000/-home-coder-Projects-homelab-harness-kit-worktrees-g11-review/f23c392b-f265-4191-bb84-5c2a852df8b7/scratchpad/bench/server
BUN=/home/coder/.local/share/mise/installs/bun/1.4.4/bin/bun
cd /home/coder/Projects/homelab/harness-kit.worktrees/g12-int
T=$PWD/docs/research/studies/2026-12-18-hook-client-latency/evidence/server-compat.txt
for mode in aot bun; do
  export HOOK_LOG_FILE=$SC/c7.log PORT=18794 HOOK_SOCKET=/tmp/hs-$mode.sock HOOK_INSTALL_DIR=$SC/install-bundle BUN_OPTIONS=--conditions=stateforge-source
  if [ $mode = aot ]; then $SC/hooks-server-aot > $SC/c7.out 2>&1 & else $BUN packages/hooks-server/src/server.ts > $SC/c7.out 2>&1 & fi
  P=$!; sleep 1.5
  echo "# 7 $mode: socket POST $(curl -s -o /dev/null -w %{http_code} --unix-socket /tmp/hs-$mode.sock -XPOST http://localhost/hook/claude -H content-type:application/json -d @$SC/p2.json)" >> $T
  for p in /install/install.sh /install/manifest.json; do echo "#   $mode GET $p -> $(curl -s -o /dev/null -w %{http_code} --unix-socket /tmp/hs-$mode.sock http://localhost$p)" >> $T; done
  kill $P; sleep .3
done
