#!/bin/bash
# G13 latency acceptance, round 3 (code with the review fixes). Sources acceptance2.sh (which sources acceptance.sh). Nothing here deletes anything.
#   ACCEPT_SCRATCH=<dir> ACCEPT_WORK=<work dir made by setup>; . acceptance3.sh; load; phase_forms 100 | phase_codex3 100 | phase_tail N
# shellcheck source=acceptance2.sh
. "$(dirname "${BASH_SOURCE[0]}")/acceptance2.sh"

phase_codex3() { # N Codex sessions, each runs the shell `true` three times: N SessionStart and 3N PreToolUse/PostToolUse samples
  local n=${1:-100} i f
  codex_prepare a
  SINK_PORT=$(python3 -I -c "import socket;s=socket.socket();s.bind(('127.0.0.1',0));print(s.getsockname()[1])")
  nohup bun "$HERE/codex-sink.ts" "$SINK_PORT" "$WORK/codex-sink-3.jsonl" >"$WORK/sink-3.log" 2>&1 &
  echo $! >"$WORK/sink.pid"; sleep 1
  stop_agent a
  codex_once a c3warmup 0 "$CODEX_PROMPT"
  for i in $(seq "$n"); do codex_once a c3 "$i" "$CODEX_PROMPT"; done
  kill "$(cat "$WORK/sink.pid")" 2>/dev/null || true
  printf 'run\tevent\tms\trc\n' >"$WORK/codex3.tsv"
  for f in "$WORK"/logs/codex-a-c3-*.wrap.tsv; do
    [ -f "$f" ] || continue
    awk -F'\t' -v OFS='\t' -v r="$(basename "$f" .wrap.tsv | sed 's/.*-//')" '{printf "%s\t%s\t%.3f\t%s\n", r, $2, $3/1000, $4}' "$f" >>"$WORK/codex3.tsv"
  done
}
