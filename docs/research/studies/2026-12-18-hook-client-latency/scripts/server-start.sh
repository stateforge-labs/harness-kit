#!/bin/sh
# usage: server-start.sh <port> <logfile> [policyurl]  -> runs bun src/server.ts in the background; prints pid
BUN=/home/coder/.local/share/mise/installs/bun/1.4.4/bin/bun
cd /home/coder/Projects/homelab/harness-kit.worktrees/g12-int/packages/hooks-server
export BUN_OPTIONS=--conditions=stateforge-source PORT=$1 HOOK_LOG_FILE=$2
if [ -n "$3" ]; then export HOOK_ADMISSION=trusted-proxy HOOK_POLICY_URL=$3; fi
exec $BUN src/server.ts
