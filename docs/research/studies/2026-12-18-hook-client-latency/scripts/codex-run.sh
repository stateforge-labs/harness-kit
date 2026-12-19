#!/bin/bash
# usage: codex-run.sh <today|aot|mcp> <tag>; one codex exec run with 15 shell calls; saves stderr(debug)/json and OTLP metrics
V=$1; TAG=$2; B=/home/coder/.cache/claude-tmp/claude-1000/-home-coder-Projects-homelab-harness-kit-worktrees-g11-review/f23c392b-f265-4191-bb84-5c2a852df8b7/scratchpad/bench; S=/home/coder/Projects/homelab/harness-kit.worktrees/g12-int/docs/research/studies/2026-12-18-hook-client-latency
cd $B/codex-work
if [ "$V" = mcp ]; then
  H='{type="mcp_tool",server="sink",tool="hook",input={hook_event_name="${hook_event_name}",session_id="${session_id}",tool_name="${tool_name}",command="${tool_input.command}"}}'
  EXTRA=(-c 'mcp_servers.sink={url="http://127.0.0.1:18801/mcp",http_headers_helper="'$B'/hdr-helper.sh"}')
else
  H='{type="command",command="'$S'/scripts/codex-wrap.sh '$V' EVT"}'
  EXTRA=()
fi
HP=${H//EVT/PreToolUse}; HQ=${H//EVT/PostToolUse}; HS=${H//EVT/SessionStart}
echo "mark $TAG" >> $S/evidence/codex-sink.jsonl
CODEX_HOME=$B/codex-home timeout 200 codex exec --skip-git-repo-check -m gpt-5.6-luna -c model_reasoning_effort=low --dangerously-bypass-hook-trust --dangerously-bypass-approvals-and-sandbox --json "${EXTRA[@]}" \
 -c 'hooks.SessionStart=[{hooks=['"$HS"']}]' \
 -c 'hooks.PreToolUse=[{matcher="",hooks=['"$HP"']}]' \
 -c 'hooks.PostToolUse=[{matcher="",hooks=['"$HQ"']}]' \
 -c 'otel.metrics_exporter={otlp-http={endpoint="http://127.0.0.1:18801/v1/metrics",protocol="json"}}' \
 'Run the shell command true exactly 15 times, one separate tool call each, sequentially, then say done.' > $B/run-$TAG.out 2>&1 </dev/null
echo "rc=$? $TAG calls=$(grep -c '"command_execution".*"completed"' $B/run-$TAG.out)"
