#!/bin/bash
# G13 latency acceptance on the BUILT artifacts (docs: ../evidence/acceptance-summary.md). Runnable again; every run makes its own work dir.
#   ACCEPT_SCRATCH=<dir for the temp work dir>  bash acceptance.sh all [N_WARM] [N_COLD]
# phases: setup | claude [N] | codex [N] | direct [N cold] | control [N] | cold [N] | down [N] | collect | teardown   (ACCEPT_WORK=<dir> picks a work dir made by setup)
# Needs: bun 1.4.4, real claude and codex (logged in), curl, python3, the repository checkout this file is in.
# Nothing here prints or keeps a token: the sandbox login comes from a fake Authentik; the real Codex login is only linked (never copied).
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
STUDY=$(dirname "$HERE")
REPO=$(cd "$STUDY/../../../.." && pwd)
EV=$STUDY/evidence
SCRATCH=${ACCEPT_SCRATCH:?set ACCEPT_SCRATCH to a scratch directory}
export BUN_OPTIONS=--conditions=stateforge-source

CLAUDE_MODEL=haiku
CODEX_MODEL=gpt-5.6-luna
CLAUDE_PROMPT='Use the Agent tool once to start a subagent (subagent_type general-purpose, model haiku) whose whole task is to reply with the word ok. Then run the shell command true with the Bash tool 4 times, one call each. Then say done.'
CLAUDE_COLD_PROMPT='Run the shell command true with the Bash tool once, then say done.'
CODEX_PROMPT='Run the shell command true exactly 3 times, one separate tool call each, then say done.'
CODEX_COLD_PROMPT='Reply with the single word ok.'

[ "${BASH_SOURCE[0]}" != "$0" ] || [ -n "${ACCEPT_WORK:-}" ] || { [ "${1:-}" = setup ] || [ "${1:-}" = all ] || { echo "ACCEPT_WORK is not set" >&2; exit 2; }; }

find_real() { # a real harness binary: skip the agent-slices and rm-guard wrapper directories
  local IFS=: d
  for d in $PATH; do
    case $d in *agent-slices*|*rm-guard*) continue ;; esac
    if [ -x "$d/$1" ] && [ ! -d "$d/$1" ]; then echo "$d/$1"; return 0; fi
  done
  return 1
}
now_ms() { date +%s%3N; }
mask() { sed -E -e "s#${WORK:-/nonexistent}#<work>#g" -e "s#$HOME#<home>#g" -e 's#(^|[^ab])/home/[A-Za-z0-9_.-]+#\1<home>#g'; }

load() { WORK=${ACCEPT_WORK:-${WORK:-}}; [ -f "$WORK/env.sh" ] && . "$WORK/env.sh"; }

sbenv() { # fills SBE (env assignments) for sandbox $1 (a or b)
  local d=$WORK/sb-$1
  SBE=(XDG_CONFIG_HOME="$d/home/.config" XDG_DATA_HOME="$d/home/.local/share" XDG_RUNTIME_DIR="$d/run" "CODEX_HOME=$d/home/.codex")
  if [ "$1" = b ]; then SBE+=("PATH=$WORK/binb:$RB:$PATH"); fi
}
state_of() { echo "$WORK/sb-$1/home/.local/share/harness-hooks"; }
sock_of() { echo "$WORK/sb-$1/run/harness-hooks/agent.sock"; }
stop_agent() { python3 -I "$HERE/acceptance-agent-stop.py" "$(sock_of "$1")" || echo "warning: agent $1 did not stop" >&2; }
evict_files() { # files the hook client reads, dropped from the page cache
  local s; s=$(state_of "$1")
  if [ "$1" = a ]; then python3 -I "$HERE/evict.py" "$s/versions/0/bin/harness-hooks"
  else python3 -I "$HERE/evict.py" "$s"/versions/0/shim/* "$s"/versions/0/agent/* "$RB/bun" 2>/dev/null || true; fi
}

install_sb() { # <a|b> <dir with the harness links first on PATH>
  local d=$WORK/sb-$1 login=$WORK/login-$1.json
  mkdir -p "$d/home" "$d/run" && chmod 700 "$d/run"
  curl -fsS "$HU/install/install.sh" -o "$WORK/install.sh"
  curl -fsS "$FRONT/__mint" >"$login" && chmod 600 "$login"
  env -i HOME="$d/home" PATH="$2:$RB:/usr/bin:/bin" XDG_CONFIG_HOME="$d/home/.config" XDG_DATA_HOME="$d/home/.local/share" \
    XDG_RUNTIME_DIR="$d/run" LANG=C HOOK_TOKEN_STORE=file \
    sh "$WORK/install.sh" --url "$HU" --issuer "$ISSUER" --login-file "$login" --apply >"$WORK/logs/install-$1.log" 2>&1
  : # no deletes (owner rule): the login file stays in the run directory
}

setup() {
  WORK=$(mktemp -d "$SCRATCH/accept.XXXXXX")
  mkdir -p "$WORK"/{logs,work,bin,binb}
  REAL_CLAUDE=$(find_real claude); REAL_CODEX=$(find_real codex)
  RB=$(dirname "$(mise which bun 2>/dev/null || find_real bun)")
  ln -s "$REAL_CLAUDE" "$WORK/bin/claude"; ln -s "$REAL_CODEX" "$WORK/bin/codex"
  ln -s "$REAL_CLAUDE" "$WORK/binb/claude"; ln -s "$REAL_CODEX" "$WORK/binb/codex"
  printf '#!/bin/sh\n[ "${1:-}" = -m ] && echo vax || echo Plan9\n' >"$WORK/binb/uname" && chmod +x "$WORK/binb/uname"
  echo "work dir ready"
  (cd "$REPO/packages/hooks-server" && bun scripts/build-install.ts --out "$WORK/bundle" --platforms linux-x64) 2>&1 | tail -2
  nohup bun "$HERE/acceptance-front.ts" "$WORK/bundle" "$WORK/info.json" "$WORK/server-timing.tsv" >"$WORK/front.log" 2>&1 &
  echo $! >"$WORK/front.pid"
  local i; for i in $(seq 100); do [ -s "$WORK/info.json" ] && break; sleep 0.1; done
  [ -s "$WORK/info.json" ] || { echo "front did not start" >&2; exit 1; }
  HU=$(python3 -I -c "import json,sys;print(json.load(open(sys.argv[1]))['hooksUrl'])" "$WORK/info.json")
  ISSUER=$(python3 -I -c "import json,sys;print(json.load(open(sys.argv[1]))['issuer'])" "$WORK/info.json")
  FRONT=$(python3 -I -c "import json,sys;print(json.load(open(sys.argv[1]))['front'])" "$WORK/info.json")
  cat >"$WORK/env.sh" <<ENV
WORK=$WORK
RB=$RB
HU=$HU
ISSUER=$ISSUER
FRONT=$FRONT
ENV
  install_sb a "$WORK/bin"
  [ -n "${ACCEPT_ONLY_A:-}" ] || install_sb b "$WORK/binb"
  local s; s=$(state_of a)
  grep -q '^HOOK_BIN=' "$WORK/sb-a/home/.config/harness-hooks/client.env" || { echo "sandbox a is not on the binary path" >&2; exit 1; }
  echo "negotiated a: $(cat "$s/negotiated")"
  : >"$WORK/runs.tsv"
  if [ -z "${ACCEPT_ONLY_A:-}" ]; then
    grep -q '^HOOK_RUNTIME=' "$WORK/sb-b/home/.config/harness-hooks/client.env" || { echo "sandbox b is not on the shim path" >&2; exit 1; }
    echo "negotiated b: $(cat "$(state_of b)/negotiated")"; cp "$(state_of b)/negotiated" "$WORK/negotiated-b.first"
  fi
  host_snapshot start
}

host_snapshot() { # <start|end>
  {
    echo "== $1 $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "uptime: $(uptime)"
    if [ "$1" = start ]; then
      echo "kernel: $(uname -sr) $(uname -m)"; echo "cpus: $(nproc)"
      echo "cpu model: $(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2- | sed 's/^ //')"
      echo "memory: $(awk '/MemTotal/ {printf "%.0f GB", $2/1048576}' /proc/meminfo)"
      echo "bun: $(bun --version)"; echo "claude: $("$WORK/bin/claude" --version)"; echo "codex: $("$WORK/bin/codex" --version)"
      echo "repo commit: $(git -C "$REPO" rev-parse --short=12 HEAD) (branch $(git -C "$REPO" rev-parse --abbrev-ref HEAD))"
      echo "bundle: built with --platforms linux-x64 only (bin/linux-x64/harness-hooks.gz)"
    fi
  } >>"$WORK/host.txt"
}

record_run() { echo -e "$1\t$2\t$3\t$4\t$5\t$6\t$(cut -d' ' -f1 /proc/loadavg)" >>"$WORK/runs.tsv"; } # variant harness phase run start end load1

claude_once() { # <a|b> <phase> <n> <prompt> [claude args after the prompt flags; default: load the sandbox plugin]
  local v=$1 phase=$2 n=$3 prompt=$4; shift 4
  local t0 t1 log
  log=$WORK/logs/claude-$v-$phase-$(printf %02d "$n").log
  local plug=("$@")
  [ ${#plug[@]} -gt 0 ] || plug=(--plugin-dir "$(state_of "$v")/rendered/claude-marketplace/harness-hooks")
  sbenv "$v"; t0=$(now_ms)
  # the user's normal Claude config; only the plugin (or --settings) comes from the sandbox
  (cd "$WORK/work" && env "${SBE[@]}" ENG_PROJECT=accept ENG_AGENT_ROLE=bench timeout 240 "$WORK/bin/claude" -p --model "$CLAUDE_MODEL" \
    "${plug[@]}" --debug-file "$log" "$prompt" </dev/null >"$log.out" 2>&1) || true
  t1=$(now_ms); record_run "$v" claude "$phase" "$n" "$t0" "$t1"
}

codex_prepare() { # <a|b>: the installed hooks.json, each command wrapped by the timer; matchers widened so the shell tool fires PostToolUse
  local c=$WORK/sb-$1/home/.codex
  [ -f "$c/hooks.installed.json" ] || cp "$c/hooks.json" "$c/hooks.installed.json"
  # The real Codex login is linked, never copied: no test copies a real credential.
  [ -e "$c/auth.json" ] || [ -L "$c/auth.json" ] || ln -s "$HOME/.codex/auth.json" "$c/auth.json"
  [ -L "$c/auth.json" ] || { echo "$c/auth.json is not a link to the real login; refusing to run (no credential copies)" >&2; exit 1; }
  python3 -I "$HERE/acceptance-codex-hooks.py" "$1" "$c/hooks.installed.json" "$HERE/acceptance-wrap.sh" "$c/hooks.json" --wide-matchers
}
codex_cleanup() { :; }  # no deletes (owner rule); the auth.json in the run directory is only a link

codex_once() { # <a|b> <phase> <n> <prompt>
  local v=$1 phase=$2 n=$3 prompt=$4 t0 t1 tag
  tag=codex-$v-$phase-$(printf %02d "$n")
  sbenv "$v"; t0=$(now_ms)
  echo "{\"k\":\"mark\",\"tag\":\"$tag\"}" >>"$WORK/codex-sink.jsonl"
  (cd "$WORK/work" && env "${SBE[@]}" ACCEPT_WRAP_TSV="$WORK/logs/$tag.wrap.tsv" timeout 200 "$WORK/bin/codex" exec --skip-git-repo-check \
    -m "$CODEX_MODEL" -c model_reasoning_effort=low --dangerously-bypass-hook-trust --dangerously-bypass-approvals-and-sandbox --json \
    -c "otel.metrics_exporter={otlp-http={endpoint=\"http://127.0.0.1:$SINK_PORT/v1/metrics\",protocol=\"json\"}}" \
    "$prompt" </dev/null >"$WORK/logs/$tag.out" 2>&1) || true
  t1=$(now_ms); record_run "$v" codex "$phase" "$n" "$t0" "$t1"
}

other() { [ "$1" = a ] && echo b || echo a; }
interleave() { # <fn> <phase> <N> <prompt>: run 0 is a warm-up of each variant (kept apart); then N runs, a/b alternating who goes first
  local fn=$1 phase=$2 n=$3 prompt=$4 i first
  for first in a b; do "$fn" "$first" warmup 0 "$prompt"; done
  sleep 6   # a first shim session starts a background `install.sh --refresh`; let it finish
  for i in $(seq "$n"); do
    first=a; [ $((i % 2)) = 0 ] && first=b
    "$fn" "$first" "$phase" "$i" "$prompt"; "$fn" "$(other "$first")" "$phase" "$i" "$prompt"
  done
}

phase_claude() {
  local n=${1:-40}
  stop_agent a; stop_agent b
  interleave claude_once warm "$n" "$CLAUDE_PROMPT"
  cmp -s "$(state_of b)/negotiated" "$WORK/negotiated-b.first" || echo "WARNING: sandbox b was renegotiated during the runs" >&2
}

phase_codex() {
  local n=${1:-40}
  trap codex_cleanup EXIT
  codex_prepare a; codex_prepare b
  SINK_PORT=$(python3 -I -c "import socket;s=socket.socket();s.bind(('127.0.0.1',0));print(s.getsockname()[1])")
  nohup bun "$HERE/codex-sink.ts" "$SINK_PORT" "$WORK/codex-sink.jsonl" >"$WORK/sink.log" 2>&1 &
  echo $! >"$WORK/sink.pid"; sleep 1
  stop_agent a; stop_agent b
  interleave codex_once warm "$n" "$CODEX_PROMPT"
  kill "$(cat "$WORK/sink.pid")" 2>/dev/null || true
  codex_cleanup; trap - EXIT
}

phase_cold() { # N cold sessions per harness and variant: agent stopped, client files evicted, then the first hook of a fresh session
  local n=${1:-10} i v
  for i in $(seq "$n"); do
    for v in a b; do
      stop_agent "$v"; evict_files "$v"; sleep 0.3
      claude_once "$v" cold "$i" "$CLAUDE_COLD_PROMPT"
    done
  done
  trap codex_cleanup EXIT
  codex_prepare a; codex_prepare b
  SINK_PORT=$(python3 -I -c "import socket;s=socket.socket();s.bind(('127.0.0.1',0));print(s.getsockname()[1])")
  nohup bun "$HERE/codex-sink.ts" "$SINK_PORT" "$WORK/codex-sink-cold.jsonl" >"$WORK/sink-cold.log" 2>&1 &
  echo $! >"$WORK/sink.pid"; sleep 1
  for i in $(seq "$n"); do
    for v in a b; do
      stop_agent "$v"; evict_files "$v"; sleep 0.3
      codex_once "$v" cold "$i" "$CODEX_COLD_PROMPT"
    done
  done
  kill "$(cat "$WORK/sink.pid")" 2>/dev/null || true
  codex_cleanup; trap - EXIT
}

phase_down() { # Claude http hook with the agent down and nothing to restart it: only the PreToolUse http hook is loaded (--settings)
  local n=${1:-5} i
  python3 -I - "$(state_of a)/rendered/claude-marketplace/harness-hooks/hooks/hooks.json" "$WORK/http-only.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
json.dump({"hooks": {"PreToolUse": d["hooks"]["PreToolUse"]}}, open(sys.argv[2], "w"))
PY
  chmod 600 "$WORK/http-only.json"
  : >"$WORK/logs/down-markers.txt"
  for i in $(seq "$n"); do
    stop_agent a
    claude_once a down "$i" "$CLAUDE_COLD_PROMPT" --settings "$WORK/http-only.json"
    # the tool ran when Claude Code dispatched it after the hook error
    if grep -q "tool_dispatch_start tool=Bash" "$WORK/logs/claude-a-down-$(printf %02d "$i").log"; then echo "$i tool-ran" >>"$WORK/logs/down-markers.txt"; else echo "$i tool-blocked" >>"$WORK/logs/down-markers.txt"; fi
    [ -S "$(sock_of a)" ] && echo "$i agent-restarted" >>"$WORK/logs/down-markers.txt" || echo "$i agent-still-down" >>"$WORK/logs/down-markers.txt"
  done
}

phase_control() { # the floor of Claude Code's own timer: a command hook that does nothing, on the events the plugin uses
  local n=${1:-10} i
  python3 -I - "$WORK/control.json" <<'PY'
import json, sys
hook = [{"hooks": [{"type": "command", "command": "/bin/true", "timeout": 10}]}]
json.dump({"hooks": {"SessionStart": hook, "PreToolUse": hook}}, open(sys.argv[1], "w"))
PY
  for i in $(seq "$n"); do claude_once a control "$i" "$CLAUDE_COLD_PROMPT" --settings "$WORK/control.json"; done
}

direct_candidates() { # candidates.json for bench.ts: the client commands as the harnesses run them, fed the repository's fixtures
  python3 -I - "$WORK" "$REPO/packages/hooks/fixtures" "$PATH" <<'PY'
import json, os, sys
work, fx, path = sys.argv[1:4]
def env(v):
    d = f"{work}/sb-{v}"
    e = {"XDG_CONFIG_HOME": f"{d}/home/.config", "XDG_DATA_HOME": f"{d}/home/.local/share", "XDG_RUNTIME_DIR": f"{d}/run", "PATH": path}
    if v == "b":
        e["PATH"] = f"{work}/binb:{path}"
    return e
st = lambda v: f"{work}/sb-{v}/home/.local/share/harness-hooks"
c = []
for harness, event, fixture in [("claude", "SessionStart", "claude/SessionStart/01-startup.json"), ("claude", "PreToolUse", "claude/PreToolUse/04-bash.json"), ("codex", "SessionStart", "codex/SessionStart/01-startup.json"), ("codex", "PreToolUse", "codex/PreToolUse/01-bash.json")]:
    if not os.path.exists(f"{fx}/{fixture}"):
        continue
    c.append({"name": f"a-{harness}-{event}", "cmd": [f"{st('a')}/current/bin/harness-hooks", "hook", harness, event], "env": env("a"), "stdin": f"{fx}/{fixture}", "expect": "{"})
    c.append({"name": f"b-{harness}-{event}", "cmd": ["sh", f"{st('b')}/current/shim/run-shim.sh", harness, event], "env": env("b"), "stdin": f"{fx}/{fixture}", "expect": "{"})
json.dump(c, open(f"{work}/direct.json", "w"), indent=1)
PY
}

phase_direct() { # the client commands timed by bench.ts (spawn to exit, no harness around them); then cold: agent stopped, files evicted
  local n=${1:-50} i v ms fixture=$REPO/packages/hooks/fixtures/claude/SessionStart/01-startup.json st
  direct_candidates
  bun "$HERE/bench.ts" "$WORK/direct.json" "$n" warm "$WORK/direct-warm.tsv" >"$WORK/direct-warm.summary.txt"
  printf 'round\tcandidate\tmode\tms\tok\n' >"$WORK/direct-cold.tsv"
  for i in $(seq "${2:-10}"); do
    for v in a b; do
      stop_agent "$v"; evict_files "$v"; sleep 0.3
      sbenv "$v"; st=$(state_of "$v")
      if [ "$v" = a ]; then
        ms=$(env "${SBE[@]}" python3 -I "$HERE/acceptance-time-cmd.py" "$fixture" "$st/current/bin/harness-hooks" hook claude SessionStart) && ok=1 || ok=0
      else
        ms=$(env "${SBE[@]}" python3 -I "$HERE/acceptance-time-cmd.py" "$fixture" sh "$st/current/shim/run-shim.sh" claude SessionStart) && ok=1 || ok=0
      fi
      printf '%s\t%s-claude-SessionStart\tcold\t%s\t%s\n' "$i" "$v" "$ms" "$ok" >>"$WORK/direct-cold.tsv"
    done
  done
}

phase_collect() {
  host_snapshot end
  # the raw debug logs hold the user's own hook output: kept next to the work dir, never in the repository
  mkdir -p "$SCRATCH/accept-raw-$(basename "$WORK")" && cp -r "$WORK/logs" "$WORK/server-timing.tsv" "$WORK/runs.tsv" "$SCRATCH/accept-raw-$(basename "$WORK")/"
  local s; s=$(state_of a)
  # claude samples
  {
    printf 'variant\tphase\trun\tseq\tevent\tmatcher\ttransport\tms\tok\n'
    local f base v phase n
    for f in "$WORK"/logs/claude-*.log; do
      base=$(basename "$f" .log); IFS=- read -r _ v phase n <<<"$base"
      python3 -I "$HERE/acceptance-parse-claude.py" "$v" "$n" "$f" | awk -F'\t' -v OFS='\t' -v p="$phase" '{print $1, p, $2, $3, $4, $5, $6, $7, $8}'
    done
  } >"$EV/acceptance-claude-samples.tsv"
  # codex samples (wrapper) and OTel means
  {
    printf 'variant\tphase\trun\tevent\tms\trc\n'
    local f base v phase n
    for f in "$WORK"/logs/codex-*.wrap.tsv; do
      [ -f "$f" ] || continue
      base=$(basename "$f" .wrap.tsv); IFS=- read -r _ v phase n <<<"$base"
      awk -F'\t' -v OFS='\t' -v v="$v" -v p="$phase" -v n="$n" '{printf "%s\t%s\t%s\t%s\t%.3f\t%s\n", v, p, n, $2, $3/1000, $4}' "$f"
    done
  } >"$EV/acceptance-codex-samples.tsv"
  python3 -I "$HERE/acceptance-parse-otel.py" "$WORK/codex-sink.jsonl" "$WORK/codex-sink-cold.jsonl" >"$EV/acceptance-codex-otel.tsv" || true
  # server timing with the run windows, runs and notes
  cp "$WORK/server-timing.tsv" "$EV/acceptance-server-timing.tsv"
  cp "$WORK/direct-warm.tsv" "$EV/acceptance-direct-warm.tsv"; cp "$WORK/direct-cold.tsv" "$EV/acceptance-direct-cold.tsv"
  { printf 'variant\tharness\tphase\trun\tstart_ms\tend_ms\tload1_at_end\n'; cat "$WORK/runs.tsv"; } >"$EV/acceptance-runs.tsv"
  cp "$WORK/logs/down-markers.txt" "$EV/acceptance-agent-down-markers.txt" 2>/dev/null || true
  {
    echo "# agent-down runs: what Claude Code logged for the http hook (debug log lines, paths masked)"
    grep -h -E "HTTP hook (POST|error)|Hook PreToolUse:Bash" "$WORK"/logs/claude-a-down-*.log | mask | cut -c1-240
  } >"$EV/acceptance-agent-down.txt"
  {
    echo "# one session of each variant: the hook lines of the Claude debug log (paths masked, user hooks dropped)"
    for f in "$WORK/logs/claude-a-warm-01.log" "$WORK/logs/claude-b-warm-01.log"; do
      echo "## $(basename "$f")"
      { grep -E "(harness-hooks|run-shim)|HTTP hook|Hook (Pre|Post|Sub)" "$f" | grep -v -i -E "delegation|user settings|herdr|tab-recap|hookEventName|additionalContext" | mask | cut -c1-200 | head -30; } || true
    done
  } >"$EV/acceptance-claude-hook-lines.txt"
  # installation records
  cp "$WORK/host.txt" "$EV/acceptance-host.txt"
  {
    echo "# sandbox a (binary path): \$STATE/negotiated, then the manifest text it installed"
    cat "$s/negotiated"; echo "---"; cat "$s/current/manifest.txt"
    echo; echo "# sandbox b (shim path, platform forced unknown): \$STATE/negotiated"
    cat "$(state_of b)/negotiated"
    echo; echo "# bundle manifest.json: version, serial, commit, linux-x64 binary"
    python3 -I - "$WORK/bundle/manifest.json" <<'PY'
import json, sys
m = json.load(open(sys.argv[1]))
print("version", m["version"], "serial", m["serial"], "commit", m["commit"])
for f in m["files"]:
    if f.get("platform"):
        print("binary", f["path"], "gz sha256", f["sha256"], "gz size", f["size"], "unpacked sha256", f["unpacked_sha256"], "unpacked size", f["unpacked_size"])
PY
    echo "installed binary sha256: $(sha256sum "$s/current/bin/harness-hooks" | cut -d' ' -f1)"
    echo; echo "# client.env of a and b (no secrets in it)"
    sed -E 's/^(HOOK_RELAY_KEY)=.*/\1=<masked>/' "$WORK/sb-a/home/.config/harness-hooks/client.env"; echo "---"
    cat "$WORK/sb-b/home/.config/harness-hooks/client.env"
    echo; echo "# sandbox a: Claude hooks.json as rendered (relay key masked), then the Codex hooks.json as installed"
    sed -E 's/("x-harness-hooks-key": ")[0-9a-f]+"/\1<masked>"/' "$s/rendered/claude-marketplace/harness-hooks/hooks/hooks.json"
    echo "---"; cat "$WORK/sb-a/home/.codex/hooks.installed.json"
  } 2>&1 | mask >"$EV/acceptance-install.txt"
  mask <"$WORK/logs/install-a.log" >"$EV/acceptance-install-a.log"; mask <"$WORK/logs/install-b.log" >"$EV/acceptance-install-b.log"
  python3 -I "$HERE/acceptance-stats.py" "$EV" >"$EV/acceptance-tables.md"
}

phase_teardown() {
  local v
  for v in a b; do [ -S "$(sock_of "$v")" ] && stop_agent "$v" || true; done
  [ -f "$WORK/sink.pid" ] && kill "$(cat "$WORK/sink.pid")" 2>/dev/null || true
  [ -f "$WORK/front.pid" ] && kill "$(cat "$WORK/front.pid")" 2>/dev/null || true
  sleep 1
  codex_cleanup
  echo "processes that still name the work dir:"; ps -eo pid,args | grep -F "$WORK" | grep -v grep || echo "  none"
  : # no deletes (owner rule): the run directory is left in place
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
case ${1:-} in
  setup) setup ;;
  all)
    setup; load
    phase_claude "${2:-40}"; phase_codex "${2:-40}"; phase_direct 50 10; phase_control 10; phase_cold "${3:-10}"; phase_down 5; phase_collect; phase_teardown ;;
  *)
    load
    case $1 in
      claude) phase_claude "${2:-40}" ;; codex) phase_codex "${2:-40}" ;; cold) phase_cold "${2:-10}" ;; down) phase_down "${2:-5}" ;;
      direct) phase_direct 50 "${2:-10}" ;; control) phase_control "${2:-10}" ;; collect) phase_collect ;; teardown) phase_teardown ;;
      *) echo "usage: acceptance.sh all|setup|claude|codex|cold|down|collect|teardown" >&2; exit 2 ;;
    esac ;;
esac
fi
