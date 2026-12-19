#!/bin/sh
# builds one-line JSON bodies: PreToolUse write/bash/read, PostToolUse, SubagentStart (a fixed mix)
F=/home/coder/Projects/homelab/harness-kit.worktrees/g12-int/packages/hooks/fixtures/claude
OUT=$1
: > $OUT
for f in PreToolUse/01-write PreToolUse/02-bash PreToolUse/06-read PostToolUse/01-write PostToolUse/03-bash SubagentStart/01-base; do
  jq -c . $F/$f.json >> $OUT
done
